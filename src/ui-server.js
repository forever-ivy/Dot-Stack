
'use strict'

const { unknownSnapshot } = require('./capabilities')

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { VALID_EFFORTS, VALID_MODES } = require('./config')
const { listPresetSummaries } = require('./presets')
const { listAvailableSkills } = require('./skill-loader')
const pkg = require('../package.json')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const LOOPBACK_HOST_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i

function extractHostname(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end !== -1 ? raw.slice(0, end + 1) : raw
  }
  return raw.split(':')[0]
}

function verifyLoopbackRequest(req, { allowNonLoopback = false, requireJsonContentType = false } = {}) {
  if (!allowNonLoopback) {
    const hostName = extractHostname(req.headers?.host)
    if (!hostName || !LOOPBACK_HOST_NAMES.has(hostName)) {
      return { ok: false, status: 403, error: 'Forbidden Host header (DNS rebinding guard)' }
    }
  }

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase()
  if (secFetchSite === 'cross-site') {
    return { ok: false, status: 403, error: 'Cross-site browser requests are forbidden' }
  }

  let loopbackOrigin = null
  if (req.headers?.origin !== undefined) {
    const origin = String(req.headers.origin).trim()
    if (!LOOPBACK_ORIGIN_RE.test(origin)) {
      return { ok: false, status: 403, error: 'Cross-origin browser requests are forbidden' }
    }
    loopbackOrigin = origin
  }

  if (requireJsonContentType) {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase()
    if (!ct.includes('application/json')) {
      return { ok: false, status: 415, error: 'Content-Type must be application/json' }
    }
  }

  return { ok: true, loopbackOrigin }
}

function readBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length'])
    if (Number.isFinite(cl) && cl > maxBytes) {
      const err = new Error(`Payload exceeds limit of ${maxBytes} bytes`)
      err.code = 'PAYLOAD_TOO_LARGE'
      return reject(err)
    }
    const chunks = []
    let received = 0
    let aborted = false
    req.on('data', chunk => {
      if (aborted) return
      received += chunk.length
      if (received > maxBytes) {
        aborted = true
        const err = new Error(`Payload exceeds limit of ${maxBytes} bytes`)
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', err => {
      if (!aborted) reject(err)
    })
  })
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(obj))
}

function readCredentialStatus(magpieStateFile) {
  try {
    const raw = fs.readFileSync(magpieStateFile, 'utf8')
    const d = JSON.parse(raw)
    const u = d.upstreamAuth || (Array.isArray(d.accounts) && d.accounts[0]?.upstreamAuth) || null
    if (!u || !u.expires) return { available: false }
    const expiresMs = Number(u.expires)
    const remainingMs = expiresMs - Date.now()
    return {
      available: true,
      expires_at: new Date(expiresMs).toISOString(),
      expired: remainingMs <= 0,
      days_left: Math.round((remainingMs / (86400 * 1000)) * 10) / 10,
      has_refresh_token: Boolean(u.refreshToken),
    }
  } catch {
    return { available: false }
  }
}

function createUiServer({
  config,
  bridgeClient,
  jobRunner,
  jobStore,
  settingsStore,
  tokenStats = null,
  capabilityService = null,
  accountManager = null,
  computerUseInspector = null,
}) {
  const uiDir = path.resolve(config.repoRoot, 'ui')
  const sseClients = new Set()

  const onRunnerEvent = evt => {
    const frame = `event: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(frame)
      } else {
        sseClients.delete(res)
      }
    }
  }

  jobRunner.on('event', onRunnerEvent)

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': ping\n\n')
      } else {
        sseClients.delete(res)
      }
    }
  }, 20000)
  heartbeat.unref()

  const allowNonLoopback = process.env.DOT_ALLOW_NON_LOOPBACK === 'true'

  const server = http.createServer(async (req, res) => {
    const isMutatingWithJson =
      ((req.method === 'PATCH' || req.method === 'POST') && (req.url || '').startsWith('/api/settings')) ||
      ((req.method === 'POST' || req.method === 'PATCH') && (req.url || '').startsWith('/api/accounts/')) ||
      (req.method === 'PATCH' && /^\/api\/jobs\/[0-9a-f-]+(?:\?|$)/i.test(req.url || '')) ||
      (req.method === 'POST' && (
        (req.url || '') === '/api/jobs' ||
        (req.url || '').startsWith('/api/jobs/batch') ||
        /\/(apply|revert)(?:\?|$)/.test(req.url || '')
      ))
    const guard = verifyLoopbackRequest(req, {
      allowNonLoopback,
      requireJsonContentType: isMutatingWithJson,
    })
    if (!guard.ok) {
      return sendJson(res, guard.status, { error: guard.error })
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname

    // Runtime capability snapshot. Must sit before the static-asset fallback,
    // which otherwise swallows every non-/api/ GET request.
    if (req.method === 'GET' && pathname === '/capabilities') {
      try {
        const refresh = ['1', 'true'].includes(String(url.searchParams.get('refresh') || '').toLowerCase())
        const snapshot = capabilityService ? await capabilityService.getSnapshot({ refresh }) : unknownSnapshot()
        return sendJson(res, 200, snapshot)
      } catch {
        return sendJson(res, 500, { error: 'capability snapshot failed' })
      }
    }

    // Static assets (React + shadcn/ui production bundle inside ui/)
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const relName = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
      const candidate = path.resolve(uiDir, relName)
      if (candidate === uiDir || !candidate.startsWith(uiDir + path.sep)) {
        return sendJson(res, 403, { error: 'Forbidden path' })
      }
      try {
        const st = fs.statSync(candidate)
        if (!st.isFile()) return sendJson(res, 404, { error: 'UI asset not found' })
        const data = fs.readFileSync(candidate)
        const ext = path.extname(candidate).toLowerCase()
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        })
        res.end(data)
      } catch {
        sendJson(res, 404, { error: 'UI asset not found' })
      }
      return
    }

    // Token usage analytics
    if (req.method === 'GET' && pathname === '/api/stats') {
      const win = url.searchParams.get('window') || '24h'
      const data = tokenStats
        ? tokenStats.getAnalytics({ window: win })
        : { window: win, kpis: {}, rolling_5h: {}, timeline: [], by_effort: [], by_model: [], recent_turns: [] }
      return sendJson(res, 200, data)
    }

    // SSE stream
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
      })
      res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`)
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }

    // State & health
    if (req.method === 'GET' && pathname === '/api/state') {
      const [bridge, models] = await Promise.all([
        bridgeClient ? bridgeClient.checkHealth() : Promise.resolve({ ok: false }),
        bridgeClient ? bridgeClient.getModels() : Promise.resolve([]),
      ])
      const creds = accountManager
        ? accountManager.getCredentialStatus()
        : readCredentialStatus(config.magpieStateFile)
      const accountsState = accountManager ? accountManager.getPublicState() : null
      const computerUse = typeof computerUseInspector === 'function' ? computerUseInspector() : null
      const skillsList = listAvailableSkills({ customDirs: config.skillSearchDirs }).map(s => ({
        name: s.name,
        scope: s.scope,
      }))
      return sendJson(res, 200, {
        version: pkg.version,
        channel: bridge?.details?.provider || 'calpico-native',
        mcp_port: config.mcpPort,
        ui_port: config.uiPort,
        bridge_port: config.bridgePort,
        bridge,
        models: models.length ? models : [settingsStore.get().default_model],
        valid_efforts: VALID_EFFORTS,
        valid_modes: VALID_MODES,
        presets: listPresetSummaries(config.presetsFile),
        available_skills: skillsList,
        running_count: jobStore.countRunning(),
        settings: settingsStore.get(),
        credentials: creds,
        accounts: accountsState,
        computer_use: computerUse,
      })
    }

    // Accounts & Live Quota Management
    if (req.method === 'GET' && pathname === '/api/accounts') {
      if (!accountManager) return sendJson(res, 200, { selection_mode: 'auto', accounts: [] })
      return sendJson(res, 200, accountManager.getPublicState())
    }

    if (req.method === 'POST' && pathname === '/api/accounts/sync') {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const syncRes = accountManager.syncLocalAuth({ force: true })
        await accountManager.refreshQuota().catch(() => null)
        const state = accountManager.getPublicState()
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, synced: syncRes.synced, state })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/accounts/select') {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const raw = await readBodyWithLimit(req, 32 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const state = accountManager.selectAccount({
          mode: body.mode,
          accountId: body.account_id || body.accountId || null,
        })
        accountManager.refreshQuota().catch(() => {})
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, state })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/accounts/import') {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const raw = await readBodyWithLimit(req, 256 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const out = accountManager.addManualAccount({
          input: body.input,
          label: body.label || '',
          pin: Boolean(body.pin),
        })
        await accountManager.refreshQuota(out.added_id).catch(() => null)
        const state = accountManager.getPublicState()
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, added_id: out.added_id, state })
      } catch (err) {
        const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        return sendJson(res, status, { error: err.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/accounts/quota') {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const raw = await readBodyWithLimit(req, 16 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        if (body.all) {
          const state = await accountManager.refreshAllQuotas()
          jobRunner._emit('accounts_updated', state)
          return sendJson(res, 200, { ok: true, state })
        }
        const quota = await accountManager.refreshQuota(body.account_id || null)
        const state = accountManager.getPublicState()
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, quota, state })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/accounts/')) {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const targetId = decodeURIComponent(pathname.slice('/api/accounts/'.length))
        const raw = await readBodyWithLimit(req, 16 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const metaPatch = {}
        if (typeof body.gateway_ready === 'boolean') metaPatch.gatewayReady = body.gateway_ready
        if (typeof body.label === 'string') metaPatch.label = body.label.trim()
        const updated = accountManager.updateAccountMeta(targetId, metaPatch)
        if (!updated) return sendJson(res, 404, { error: 'Account not found' })
        const state = accountManager.getPublicState()
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, state })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/accounts/')) {
      if (!accountManager) return sendJson(res, 400, { error: 'Account manager not enabled' })
      try {
        const targetId = decodeURIComponent(pathname.slice('/api/accounts/'.length))
        const state = accountManager.removeAccount(targetId)
        jobRunner._emit('accounts_updated', state)
        return sendJson(res, 200, { ok: true, state })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    // Settings
    if (req.method === 'GET' && pathname === '/api/settings') {
      return sendJson(res, 200, { settings: settingsStore.get() })
    }

    if ((req.method === 'PATCH' || req.method === 'POST') && pathname === '/api/settings') {
      try {
        const raw = await readBodyWithLimit(req, 64 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const next = body.reset === true ? settingsStore.reset() : settingsStore.update(body)
        jobRunner._emit('settings_updated', next)
        return sendJson(res, 200, { settings: next })
      } catch (err) {
        const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        return sendJson(res, status, { error: err.message })
      }
    }

    // Jobs list
    if (req.method === 'GET' && pathname === '/api/jobs') {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      const includeArchived = url.searchParams.get('include_archived') !== 'false'
      const jobs = jobStore.list(limit, { includeArchived }).map(j => jobRunner.formatJobSummary(j))
      return sendJson(res, 200, {
        running_count: jobStore.countRunning(),
        max_concurrency: settingsStore.get().max_concurrency,
        jobs,
      })
    }

    // Batch archive / unarchive / delete jobs
    if (req.method === 'POST' && pathname === '/api/jobs/batch') {
      try {
        const raw = await readBodyWithLimit(req, 64 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const result = jobRunner.batchJobs({
          action: body.action,
          jobIds: body.job_ids,
          filter: body.filter,
        })
        return sendJson(res, 200, result)
      } catch (err) {
        const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        return sendJson(res, status, { error: err.message })
      }
    }

    // Submit job from UI
    if (req.method === 'POST' && pathname === '/api/jobs') {
      try {
        const raw = await readBodyWithLimit(req, config.maxBodyBytes)
        const body = JSON.parse(raw)
        const job = await jobRunner.submit(body, { source: 'ui' })
        return sendJson(res, 202, { job: jobRunner.formatJob(job) })
      } catch (err) {
        const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : err.code === 'CONCURRENCY_LIMIT' ? 429 : 400
        return sendJson(res, status, { error: err.message, active_job_ids: err.activeJobIds })
      }
    }

    // Single job detail / archive / delete
    const detailMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)$/i)
    if (req.method === 'GET' && detailMatch) {
      const job = jobStore.get(detailMatch[1])
      if (!job) return sendJson(res, 404, { error: 'Job not found' })
      return sendJson(res, 200, { job: jobRunner.formatJob(job) })
    }
    if (req.method === 'PATCH' && detailMatch) {
      try {
        const raw = await readBodyWithLimit(req, 16 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const result = jobRunner.archiveJob(detailMatch[1], Boolean(body.archived))
        return sendJson(res, 200, result)
      } catch (err) {
        const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        return sendJson(res, status, { error: err.message })
      }
    }
    if (req.method === 'DELETE' && detailMatch) {
      try {
        const result = jobRunner.deleteJob(detailMatch[1])
        return sendJson(res, 200, result)
      } catch (err) {
        const status = err.code === 'NOT_FOUND' ? 404 : 400
        return sendJson(res, status, { error: err.message })
      }
    }

    // Apply job changes from UI (local-only)
    const applyMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/apply$/i)
    if (req.method === 'POST' && applyMatch) {
      try {
        const raw = await readBodyWithLimit(req, 64 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const result = jobRunner.applyJob(applyMatch[1], {
          files: body.files,
          dryRun: Boolean(body.dry_run),
          force: Boolean(body.force),
        })
        return sendJson(res, 200, result)
      } catch (err) {
        const status = err.code === 'CONFLICT' ? 409 : 400
        return sendJson(res, status, { error: err.message, conflicts: err.conflicts })
      }
    }

    // Revert previously applied job changes from UI (local-only)
    const revertMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/revert$/i)
    if (req.method === 'POST' && revertMatch) {
      try {
        const raw = await readBodyWithLimit(req, 64 * 1024)
        const body = raw ? JSON.parse(raw) : {}
        const result = jobRunner.revertJob(revertMatch[1], {
          dryRun: Boolean(body.dry_run),
          force: Boolean(body.force),
        })
        return sendJson(res, 200, result)
      } catch (err) {
        const status = err.code === 'CONFLICT' ? 409 : 400
        return sendJson(res, status, { error: err.message, conflicts: err.conflicts })
      }
    }

    // Cancel job
    const cancelMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/cancel$/i)
    if (req.method === 'POST' && cancelMatch) {
      const result = jobRunner.cancel(cancelMatch[1])
      return sendJson(res, result.ok ? 200 : 400, result)
    }

    return sendJson(res, 404, { error: 'not found' })
  })

  server.on('close', () => {
    clearInterval(heartbeat)
    jobRunner.off('event', onRunnerEvent)
    for (const res of sseClients) {
      try { res.end() } catch {}
    }
    sseClients.clear()
  })

  return server
}

module.exports = { createUiServer, readBodyWithLimit, verifyLoopbackRequest, readCredentialStatus }
