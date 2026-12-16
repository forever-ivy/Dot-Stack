'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { VALID_EFFORTS, VALID_SETTING_EFFORTS, VALID_SYNTHESIS_EFFORTS, VALID_SETTING_MODES, VALID_STRATEGIES, atomicWriteJson } = require('./config')

class SettingsStore {
  constructor(filePath, defaults) {
    this.filePath = filePath
    this.defaults = { ...defaults }
    this.state = { ...defaults }
    this._load()
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.state = this._validatePatch(parsed, this.defaults)
      }
    } catch {
      // First run or unreadable file: stick to defaults
    }
  }

  _validatePatch(patch, base) {
    const next = { ...base }
    if (patch.default_effort !== undefined) {
      if (!VALID_SETTING_EFFORTS.includes(patch.default_effort)) {
        throw new Error(`Invalid default_effort: ${patch.default_effort}. Must be one of: ${VALID_SETTING_EFFORTS.join(', ')}`)
      }
      next.default_effort = patch.default_effort
    }
    if (patch.max_effort !== undefined) {
      if (patch.max_effort === null || patch.max_effort === '' || patch.max_effort === 'none') {
        next.max_effort = null
      } else if (VALID_EFFORTS.includes(patch.max_effort)) {
        next.max_effort = patch.max_effort
      } else {
        throw new Error(`Invalid max_effort: ${patch.max_effort}. Must be null or one of: ${VALID_EFFORTS.join(', ')}`)
      }
    }
    // Keep default_effort and max_effort mutually consistent so top-bar selection is never silently overridden by an older hidden cap
    if (next.default_effort && next.default_effort !== 'auto' && next.max_effort) {
      const defIdx = VALID_EFFORTS.indexOf(next.default_effort)
      const capIdx = VALID_EFFORTS.indexOf(next.max_effort)
      if (defIdx > capIdx) {
        if (patch.default_effort !== undefined && patch.max_effort === undefined) {
          next.max_effort = next.default_effort
        } else if (patch.max_effort !== undefined && patch.default_effort === undefined) {
          next.default_effort = next.max_effort
        }
      }
    }
    if (patch.default_count !== undefined) {
      if (patch.default_count === 'auto' || patch.default_count === null || patch.default_count === '') {
        next.default_count = 'auto'
      } else {
        const c = Number(patch.default_count)
        if (!Number.isInteger(c) || c < 0 || c > 6) {
          throw new Error('default_count must be "auto" or an integer between 0 and 6')
        }
        next.default_count = c
      }
    }
    if (patch.default_model !== undefined) {
      if (typeof patch.default_model !== 'string' || !/^gpt-\d[\w.-]*$/.test(patch.default_model.trim())) {
        throw new Error('default_model must be a valid GPT model id (e.g. gpt-6.3-astra)')
      }
      next.default_model = patch.default_model.trim()
    }
    if (patch.default_mode !== undefined) {
      if (!VALID_SETTING_MODES.includes(patch.default_mode)) {
        throw new Error(`default_mode must be one of: ${VALID_SETTING_MODES.join(', ')}`)
      }
      next.default_mode = patch.default_mode
    }
    if (patch.max_concurrency !== undefined) {
      const m = Number(patch.max_concurrency)
      if (!Number.isInteger(m) || m < 1 || m > 8) {
        throw new Error('max_concurrency must be an integer between 1 and 8')
      }
      next.max_concurrency = m
    }
    if (patch.job_timeout_ms !== undefined) {
      const t = Number(patch.job_timeout_ms)
      if (!Number.isInteger(t) || t < 5000 || t > 3600000) {
        throw new Error('job_timeout_ms must be an integer between 5000 and 3600000')
      }
      next.job_timeout_ms = t
    }
    if (patch.idle_timeout_ms !== undefined) {
      const t = Number(patch.idle_timeout_ms)
      if (!Number.isInteger(t) || t < 5000 || t > 3600000) {
        throw new Error('idle_timeout_ms must be an integer between 5000 and 3600000')
      }
      next.idle_timeout_ms = t
    }
    if (patch.structured_subagent_replies !== undefined) {
      if (typeof patch.structured_subagent_replies !== 'boolean') {
        throw new Error('structured_subagent_replies must be a boolean')
      }
      next.structured_subagent_replies = patch.structured_subagent_replies
    }
    if (patch.panel_override !== undefined) {
      if (typeof patch.panel_override !== 'boolean') {
        throw new Error('panel_override must be a boolean')
      }
      next.panel_override = patch.panel_override
    }
    if (patch.auto_match_session !== undefined) {
      if (typeof patch.auto_match_session !== 'boolean') {
        throw new Error('auto_match_session must be a boolean')
      }
      next.auto_match_session = patch.auto_match_session
    }
    if (patch.default_strategy !== undefined) {
      if (!VALID_STRATEGIES.includes(patch.default_strategy)) {
        throw new Error(`default_strategy must be one of: ${VALID_STRATEGIES.join(', ')}`)
      }
      next.default_strategy = patch.default_strategy
    }
    if (patch.default_preset !== undefined) {
      const p = String(patch.default_preset || 'auto').trim()
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(p)) {
        throw new Error('default_preset must be "auto" or a valid preset name')
      }
      next.default_preset = p
    }
    if (patch.synthesis_effort !== undefined) {
      if (!VALID_SYNTHESIS_EFFORTS.includes(patch.synthesis_effort)) {
        throw new Error(`synthesis_effort must be one of: ${VALID_SYNTHESIS_EFFORTS.join(', ')}`)
      }
      next.synthesis_effort = patch.synthesis_effort
    }
    if (patch.anti_downgrade_retry !== undefined) {
      if (typeof patch.anti_downgrade_retry !== 'boolean') {
        throw new Error('anti_downgrade_retry must be a boolean')
      }
      next.anti_downgrade_retry = patch.anti_downgrade_retry
    }
    if (patch.auto_failover_account !== undefined) {
      if (typeof patch.auto_failover_account !== 'boolean') {
        throw new Error('auto_failover_account must be a boolean')
      }
      next.auto_failover_account = patch.auto_failover_account
    }
    if (patch.auto_shard_rooms !== undefined) {
      if (typeof patch.auto_shard_rooms !== 'boolean') {
        throw new Error('auto_shard_rooms must be a boolean')
      }
      next.auto_shard_rooms = patch.auto_shard_rooms
    }
    if (patch.allowed_roots !== undefined) {
      if (patch.allowed_roots === null) {
        next.allowed_roots = null
      } else if (Array.isArray(patch.allowed_roots)) {
        if (patch.allowed_roots.length > 32) {
          throw new Error('allowed_roots supports at most 32 entries')
        }
        next.allowed_roots = patch.allowed_roots.map((entry) => {
          if (typeof entry !== 'string' || entry.trim() === '') {
            throw new Error('allowed_roots entries must be non-empty absolute paths')
          }
          const trimmed = entry.trim()
          if (!path.isAbsolute(trimmed)) {
            throw new Error(`allowed_roots entry must be an absolute path: ${trimmed}`)
          }
          return trimmed
        })
      } else {
        throw new Error('allowed_roots must be null or an array of absolute directory paths')
      }
    }
    return next
  }

  get() {
    return { ...this.state }
  }

  update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Settings patch must be an object')
    }
    this.state = this._validatePatch(patch, this.state)
    this.save()
    return this.get()
  }

  getAllowedRoots() {
    const list = this.state.allowed_roots
    if (!Array.isArray(list) || list.length === 0) return null
    return list.slice()
  }

  setAllowedRoots(roots) {
    const patch = { allowed_roots: roots === null || roots === undefined ? null : (Array.isArray(roots) ? roots : [roots]) }
    const next = this.update(patch)
    const list = next.allowed_roots
    return Array.isArray(list) && list.length > 0 ? list.slice() : null
  }

  reset() {
    this.state = { ...this.defaults }
    this.save()
    return this.get()
  }

  save() {
    atomicWriteJson(this.filePath, this.state)
  }
}

module.exports = { SettingsStore }
