'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { atomicWriteJson } = require('./config')

function stripLargeFileContents(args) {
  if (!args || typeof args !== 'object') return {}
  const { files, ...rest } = args
  const out = { ...rest }
  if (Array.isArray(files) && files.length > 0) {
    out.filesMeta = files.map(f => ({
      name: String(f?.name || ''),
      bytes: typeof f?.content === 'string' ? Buffer.byteLength(f.content) : 0,
    }))
  }
  return out
}

class JobStore {
  constructor(filePath, { maxJobs = 50, ttlHours = 72 } = {}) {
    this.filePath = filePath
    this.changesDir = path.join(path.dirname(filePath), 'job-changes')
    this.maxJobs = maxJobs
    this.ttlHours = ttlHours
    this.jobs = {}
    this.changesCache = new Map()
    this._saveTimer = null
    this._loadAndRecover()
  }

  _cacheChanges(id, changes) {
    this.changesCache.delete(id)
    this.changesCache.set(id, changes)
    if (this.changesCache.size > 8) {
      const oldest = this.changesCache.keys().next().value
      this.changesCache.delete(oldest)
    }
  }

  _offloadResultChanges(id, result) {
    if (!result || typeof result !== 'object') return result
    if (!Array.isArray(result.changes) || result.changes.length === 0) return result
    if (!result.changes.some(c => typeof c?.content === 'string')) return result

    const changesFile = path.join(this.changesDir, `${id}.json`)
    atomicWriteJson(changesFile, result.changes)
    this._cacheChanges(id, result.changes)
    const { changes, ...rest } = result
    return {
      ...rest,
      hasExternalChanges: true,
      changesMeta: changes.map(c => ({
        name: String(c?.name || ''),
        bytes: typeof c?.content === 'string' ? Buffer.byteLength(c.content) : 0,
      })),
    }
  }

  _readOffloadedChanges(id) {
    if (this.changesCache.has(id)) return this.changesCache.get(id)
    try {
      const raw = fs.readFileSync(path.join(this.changesDir, `${id}.json`), 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this._cacheChanges(id, parsed)
        return parsed
      }
    } catch {}
    return []
  }

  _deleteOffloadedChanges(id) {
    this.changesCache.delete(id)
    try {
      fs.unlinkSync(path.join(this.changesDir, `${id}.json`))
    } catch {}
    try {
      fs.unlinkSync(path.join(this.changesDir, `${id}.backup.json`))
    } catch {}
  }

  _hydrateJob(job) {
    if (!job) return null
    if (job.result?.hasExternalChanges && !Array.isArray(job.result.changes)) {
      return {
        ...job,
        result: {
          ...job.result,
          changes: this._readOffloadedChanges(job.id),
        },
      }
    }
    return job
  }

  _loadAndRecover() {
    let loaded = {}
    let hadFile = false
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        loaded = parsed
        hadFile = true
      }
    } catch {
      loaded = {}
    }

    let dirty = false
    for (const id of Object.keys(loaded)) {
      const job = loaded[id]
      if (!job || typeof job !== 'object') {
        delete loaded[id]
        dirty = true
        continue
      }
      if (job.status === 'running') {
        job.status = 'interrupted'
        job.error = 'process restarted'
        job.finishedAt = job.finishedAt || new Date().toISOString()
        dirty = true
      }
      if (job.status !== 'running' && Array.isArray(job.agents)) {
        for (const a of job.agents) {
          if (a && a.status === 'started') {
            a.status = job.status === 'error' ? 'error' : 'interrupted'
            a.completedAt = a.completedAt || job.finishedAt || new Date().toISOString()
            if (a.duration_ms == null && a.startedAt && a.completedAt) {
              a.duration_ms = Math.max(0, Date.parse(a.completedAt) - Date.parse(a.startedAt))
            }
            dirty = true
          }
        }
      }
      if (job.args && Array.isArray(job.args.files)) {
        job.args = stripLargeFileContents(job.args)
        dirty = true
      }
      if (job.result && Array.isArray(job.result.changes) && job.result.changes.some(c => typeof c?.content === 'string')) {
        job.result = this._offloadResultChanges(id, job.result)
        dirty = true
      }
    }

    this.jobs = loaded
    const pruned = this._prune()
    if (dirty || pruned || (hadFile && Object.keys(this.jobs).length === 0)) {
      this.save()
    }
  }

  _prune() {
    const now = Date.now()
    const ttlMs = this.ttlHours * 3600 * 1000
    let changed = false

    const entries = Object.values(this.jobs)
    for (const job of entries) {
      if (job.status === 'running' || job.archived) continue
      const ts = Date.parse(job.finishedAt || job.createdAt || '') || 0
      if (ts > 0 && now - ts > ttlMs) {
        delete this.jobs[job.id]
        this._deleteOffloadedChanges(job.id)
        changed = true
      }
    }

    const activeRemaining = Object.values(this.jobs)
      .filter(j => !j.archived)
      .sort((a, b) => (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0))

    if (activeRemaining.length > this.maxJobs) {
      const toRemove = activeRemaining.length - this.maxJobs
      let removed = 0
      for (const job of activeRemaining) {
        if (removed >= toRemove) break
        if (job.status === 'running') continue
        delete this.jobs[job.id]
        this._deleteOffloadedChanges(job.id)
        removed++
        changed = true
      }
    }

    const archivedRemaining = Object.values(this.jobs)
      .filter(j => Boolean(j.archived))
      .sort((a, b) => (Date.parse(a.archivedAt || a.createdAt || '') || 0) - (Date.parse(b.archivedAt || b.createdAt || '') || 0))

    if (archivedRemaining.length > this.maxJobs * 2) {
      const toRemove = archivedRemaining.length - this.maxJobs * 2
      for (let i = 0; i < toRemove; i++) {
        const job = archivedRemaining[i]
        delete this.jobs[job.id]
        this._deleteOffloadedChanges(job.id)
        changed = true
      }
    }
    return changed
  }

  create(job) {
    const stored = {
      ...job,
      args: stripLargeFileContents(job.args),
      result: this._offloadResultChanges(job.id, job.result),
    }
    this.jobs[stored.id] = stored
    this._prune()
    this.save()
    return this._hydrateJob(this.jobs[stored.id] || null)
  }

  get(id) {
    return this._hydrateJob(this.jobs[id] || null)
  }

  update(id, patch) {
    const existing = this.jobs[id]
    if (!existing) return null
    const nextPatch = patch && patch.result
      ? { ...patch, result: this._offloadResultChanges(id, patch.result) }
      : patch
    Object.assign(existing, nextPatch)
    this._prune()
    this.save()
    return this._hydrateJob(existing)
  }

  setArchived(id, archived = true) {
    const existing = this.jobs[id]
    if (!existing) return null
    existing.archived = Boolean(archived)
    existing.archivedAt = existing.archived ? new Date().toISOString() : null
    this.save()
    return this._hydrateJob(existing)
  }

  delete(id) {
    if (!this.jobs[id]) return false
    delete this.jobs[id]
    this._deleteOffloadedChanges(id)
    this.save()
    return true
  }

  list(limit = 30, { includeArchived = true } = {}) {
    return Object.values(this.jobs)
      .filter(j => includeArchived || !j.archived)
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0))
      .slice(0, limit)
  }

  countRunning() {
    let n = 0
    for (const job of Object.values(this.jobs)) {
      if (job.status === 'running') n++
    }
    return n
  }

  getRunningIds() {
    return Object.values(this.jobs).filter(j => j.status === 'running').map(j => j.id)
  }

  markAllRunningInterrupted(reason = 'server shutting down') {
    let changed = false
    const now = new Date().toISOString()
    for (const job of Object.values(this.jobs)) {
      if (job.status === 'running') {
        job.status = 'interrupted'
        job.error = reason
        job.finishedAt = now
        changed = true
      }
    }
    if (changed) this.save()
  }

  scheduleSave(delayMs = 80) {
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      atomicWriteJson(this.filePath, this.jobs)
    }, delayMs)
    this._saveTimer.unref?.()
  }

  flushSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      atomicWriteJson(this.filePath, this.jobs)
    }
  }

  save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    atomicWriteJson(this.filePath, this.jobs)
  }
}

module.exports = { JobStore, stripLargeFileContents }
