'use strict'

// Pre-dispatch guard for the single cloud channel (chatgpt-dot-bridge, port 14326).
//
// There is exactly one cloud channel and one local channel, and both can fail in
// four known ways. When one does, the run stops with a stable code: no retry and
// no silent fallback, because a second attempt spends the same quota twice and a
// fallback would hide the real failure from the caller.

const ERROR_CODES = Object.freeze({
  QUOTA_EXHAUSTED: 'NATIVE_QUOTA_EXHAUSTED',
  AUTH: 'NATIVE_AUTH',
  REROUTED: 'NATIVE_REROUTED',
  TIMEOUT: 'NATIVE_TIMEOUT',
})

const CHANNELS = Object.freeze({ CLOUD: 'cloud', LOCAL: 'local' })

const PATTERN_ORDER = [
  [ERROR_CODES.AUTH, /\b(401|403)\b|unauthori[sz]ed|unauthenticated|auth(?:entication)? (?:failed|error|expired)|token (?:expired|invalid|revoked)|invalid_api_key|permission denied|鉴权|登录态/i],
  [ERROR_CODES.QUOTA_EXHAUSTED, /quota|insufficient[ _]?quota|usage limit|rate[ _]?limit|too many requests|\b429\b|额度|用量上限/i],
  [ERROR_CODES.TIMEOUT, /timeout|timed out|ETIMEDOUT|deadline exceeded|idle timeout|超时/i],
  [ERROR_CODES.REROUTED, /re-?routed|rerouted|redirected|reroute|downgrad|switched (?:model|account)|降级|路由切换/i],
]

/** @returns {{ allowed: false, reason: string }} */
function canFallbackToBridge() {
  return { allowed: false, reason: 'single_cloud_channel' }
}

function resolveExecutionChannel({ requested = CHANNELS.CLOUD } = {}) {
  if (requested !== CHANNELS.CLOUD && requested !== CHANNELS.LOCAL) {
    return { ok: false, channel: null, code: null, reason: 'unknown_channel', message: `Unknown execution channel: ${String(requested)}` }
  }
  return { ok: true, channel: requested, code: null, reason: 'explicit', message: '' }
}

function classifyNativeError(err) {
  const message = typeof err === 'string' ? err : String(err?.message || err || '')
  const statusCode = Number(err?.statusCode || err?.status || 0) || 0
  if (statusCode === 401 || statusCode === 403) {
    return { code: ERROR_CODES.AUTH, retryable: false, message, statusCode }
  }
  if (statusCode === 429) {
    return { code: ERROR_CODES.QUOTA_EXHAUSTED, retryable: false, message, statusCode }
  }
  if (err?.code === 'ETIMEDOUT' || err?.code === 'NATIVE_TIMEOUT') {
    return { code: ERROR_CODES.TIMEOUT, retryable: false, message, statusCode }
  }
  for (const [code, pattern] of PATTERN_ORDER) {
    if (pattern.test(message)) return { code, retryable: false, message, statusCode }
  }
  return { code: null, retryable: false, message, statusCode }
}

/**
 * A failure may be recovered only when it is NOT one of the four coded classes.
 * Coded failures (quota/auth/timeout/rerouted) would spend quota twice on a
 * resend, so they are never retried - the caller surfaces the code as-is.
 */
function isRetriableFailure(err) {
  return classifyNativeError(err).code === null
}

function buildFailure(code, message) {
  const err = new Error(message)
  err.code = code
  err.retryable = false
  return err
}

async function verifyExecutionChannel({ channel = CHANNELS.CLOUD, probe = null } = {}) {
  if (typeof probe !== 'function') {
    return { ok: true, channel, verified: false, code: null, message: 'no probe configured' }
  }
  let probeResult
  try {
    probeResult = await probe()
  } catch (err) {
    const classified = classifyNativeError(err)
    // An uncoded probe failure stays advisory: it is not one of the four known
    // failure classes, so blocking here would turn a missing /health route into
    // a false outage. It is still surfaced, never retried.
    if (!classified.code) {
      return { ok: true, channel, verified: true, code: null, message: classified.message || 'probe failed without a known code' }
    }
    return { ok: false, channel, verified: true, code: classified.code, message: classified.message }
  }
  if (probeResult && probeResult.ok) {
    return { ok: true, channel, verified: true, code: null, message: '' }
  }
  const probeStatusCode = Number(probeResult?.statusCode || 0)
  const classified = classifyNativeError(
    probeStatusCode
      ? { statusCode: probeStatusCode, message: String(probeResult?.message || probeResult?.error || '') }
      : (probeResult?.message || probeResult?.error || 'channel unavailable')
  )
  if (!classified.code) {
    return { ok: true, channel, verified: true, code: null, message: classified.message || 'channel unavailable' }
  }
  return { ok: false, channel, verified: true, code: classified.code, message: classified.message }
}

/**
 * Throws a coded error instead of dispatching when the cloud channel is not usable.
 * Never retries and never falls back; callers surface the code as-is.
 */
async function preflightCloudChannel({ probe = null } = {}) {
  const resolved = resolveExecutionChannel({ requested: CHANNELS.CLOUD })
  if (!resolved.ok) throw buildFailure(resolved.code || ERROR_CODES.AUTH, resolved.message)
  const verdict = await verifyExecutionChannel({ channel: CHANNELS.CLOUD, probe })
  if (!verdict.ok) {
    throw buildFailure(verdict.code, `Cloud channel preflight failed (${verdict.channel}): ${verdict.message}`)
  }
  return verdict
}

function formatNativeFailure(failure) {
  const code = failure?.code || 'NATIVE_UNKNOWN'
  const message = String(failure?.message || '').trim() || 'no message'
  return `[${code}] ${message} (retryable: false)`
}

module.exports = {
  ERROR_CODES,
  CHANNELS,
  canFallbackToBridge,
  resolveExecutionChannel,
  classifyNativeError,
  isRetriableFailure,
  verifyExecutionChannel,
  preflightCloudChannel,
  formatNativeFailure,
}
