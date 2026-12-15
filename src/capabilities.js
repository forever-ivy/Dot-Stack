'use strict'

/**
 * Runtime capability probing: cloud / local / gui.
 *
 * Design rules (see the plan's P2):
 *  - available  requires positive evidence from a real provider
 *  - unavailable requires explicit negative evidence
 *  - unknown    covers missing provider, unverifiable or timed-out probes
 *  - a healthy cloud channel proves THAT channel, not every future one
 *  - running on macOS does not by itself prove GUI permission
 *  - snapshots never carry credentials, account ids or absolute paths
 */

const STATUS = Object.freeze({
  AVAILABLE: 'available',
  UNAVAILABLE: 'unavailable',
  UNKNOWN: 'unknown',
})

const EVIDENCE = Object.freeze({
  CONFIGURED: 'configured',
  VERIFIED: 'verified',
  NOT_CONFIGURED: 'not_configured',
  PERMISSION_DENIED: 'permission_denied',
  PROBE_FAILED: 'probe_failed',
  UNSUPPORTED: 'unsupported',
  NOT_PROBED: 'not_probed',
})

const NAMES = Object.freeze(['cloud', 'local', 'gui'])

const VALID_STATUSES = new Set(Object.values(STATUS))
const VALID_EVIDENCE = new Set(Object.values(EVIDENCE))

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_CACHE_TTL_MS = 20000

function makeResult(name, status, evidence, message, extra = {}) {
  const result = { name, status, evidence, checkedAt: new Date().toISOString() }
  if (message) result.message = String(message).slice(0, 300)
  if (extra && typeof extra.detail === 'string' && extra.detail) result.detail = extra.detail.slice(0, 120)
  return result
}

function withTimeout(promise, timeoutMs) {
  if (!(timeoutMs > 0)) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('capability probe timed out')
      err.code = 'CAPABILITY_TIMEOUT'
      reject(err)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      err => { clearTimeout(timer); reject(err) }
    )
  })
}

async function runProbe(name, provider, timeoutMs) {
  if (typeof provider !== 'function') {
    return makeResult(name, STATUS.UNKNOWN, EVIDENCE.NOT_PROBED, 'no provider configured')
  }
  let raw
  try {
    raw = await withTimeout(Promise.resolve().then(() => provider()), timeoutMs)
  } catch (err) {
    if (err && err.code === 'CAPABILITY_TIMEOUT') {
      return makeResult(name, STATUS.UNKNOWN, EVIDENCE.PROBE_FAILED, 'probe timed out')
    }
    return makeResult(name, STATUS.UNKNOWN, EVIDENCE.PROBE_FAILED, err && err.message)
  }
  if (!raw || typeof raw !== 'object') {
    return makeResult(name, STATUS.UNKNOWN, EVIDENCE.PROBE_FAILED, 'provider returned no result object')
  }
  const status = VALID_STATUSES.has(raw.status) ? raw.status : STATUS.UNKNOWN
  const evidence = VALID_EVIDENCE.has(raw.evidence) ? raw.evidence : EVIDENCE.PROBE_FAILED
  return makeResult(name, status, evidence, raw.message, { detail: raw.detail })
}

function probeCloud(provider, options = {}) {
  return runProbe('cloud', provider, options.timeoutMs || DEFAULT_TIMEOUT_MS)
}

function probeLocal(provider, options = {}) {
  return runProbe('local', provider, options.timeoutMs || DEFAULT_TIMEOUT_MS)
}

function probeGui(provider, options = {}) {
  return runProbe('gui', provider, options.timeoutMs || DEFAULT_TIMEOUT_MS)
}

const PROBES = { cloud: probeCloud, local: probeLocal, gui: probeGui }

function createCapabilityService(providers = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  const cacheTtlMs = Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : DEFAULT_CACHE_TTL_MS
  let cache = null
  let inFlight = null

  async function build() {
    const results = await Promise.all(
      NAMES.map(name => PROBES[name](providers[name], { timeoutMs }))
    )
    const snapshot = { checkedAt: new Date().toISOString() }
    for (const result of results) snapshot[result.name] = result
    return snapshot
  }

  async function getSnapshot(query = {}) {
    const refresh = Boolean(query && query.refresh)
    const fresh = cache && cacheTtlMs > 0 && Date.now() - cache.at < cacheTtlMs
    if (!refresh && fresh) return cache.snapshot
    if (inFlight) return inFlight
    inFlight = build().then(snapshot => {
      cache = { at: Date.now(), snapshot }
      inFlight = null
      return snapshot
    }, err => {
      inFlight = null
      throw err
    })
    return inFlight
  }

  function invalidate() {
    cache = null
  }

  return { getSnapshot, invalidate }
}

function unknownSnapshot(message = 'capability service not configured') {
  const snapshot = { checkedAt: new Date().toISOString() }
  for (const name of NAMES) {
    snapshot[name] = makeResult(name, STATUS.UNKNOWN, EVIDENCE.NOT_PROBED, message)
  }
  return snapshot
}

module.exports = {
  STATUS,
  EVIDENCE,
  NAMES,
  createCapabilityService,
  probeCloud,
  probeLocal,
  probeGui,
  unknownSnapshot,
}
