'use strict'

const test = require('node:test')
const assert = require('node:assert')

const {
  ERROR_CODES,
  canFallbackToBridge,
  resolveExecutionChannel,
  classifyNativeError,
  verifyExecutionChannel,
  preflightCloudChannel,
  formatNativeFailure,
} = require('../src/native-routing')
const { JobRunner } = require('../src/job-runner')

function countingBridge(health) {
  const bridge = {
    delegateCalls: 0,
    async delegateStream() {
      bridge.delegateCalls++
      return { ok: true }
    },
    async checkHealth() {
      return health
    },
  }
  return bridge
}

// 1
test('native-routing: there is no bridge fallback to fall back to', () => {
  const verdict = canFallbackToBridge()
  assert.strictEqual(verdict.allowed, false)
  assert.strictEqual(verdict.reason, 'single_cloud_channel')
})

// 2
test('native-routing: channel resolution accepts the two known channels', () => {
  assert.deepStrictEqual(resolveExecutionChannel({ requested: 'cloud' }), {
    ok: true, channel: 'cloud', code: null, reason: 'explicit', message: '',
  })
  assert.strictEqual(resolveExecutionChannel({ requested: 'local' }).channel, 'local')
  assert.strictEqual(resolveExecutionChannel({}).channel, 'cloud')
})

// 3
test('native-routing: an unknown channel is rejected instead of guessed', () => {
  const out = resolveExecutionChannel({ requested: 'bridge2' })
  assert.strictEqual(out.ok, false)
  assert.strictEqual(out.code, null)
  assert.match(out.message, /bridge2/)
})

// 4
test('native-routing: 401 and 403 classify as NATIVE_AUTH', () => {
  assert.strictEqual(classifyNativeError({ statusCode: 401 }).code, ERROR_CODES.AUTH)
  assert.strictEqual(classifyNativeError({ statusCode: 403 }).code, ERROR_CODES.AUTH)
  assert.strictEqual(classifyNativeError(new Error('token expired for account')).code, ERROR_CODES.AUTH)
})

// 5
test('native-routing: 429 and quota text classify as NATIVE_QUOTA_EXHAUSTED', () => {
  assert.strictEqual(classifyNativeError({ statusCode: 429 }).code, ERROR_CODES.QUOTA_EXHAUSTED)
  assert.strictEqual(classifyNativeError(new Error('usage limit reached')).code, ERROR_CODES.QUOTA_EXHAUSTED)
})

// 6
test('native-routing: ETIMEDOUT and idle timeout text classify as NATIVE_TIMEOUT', () => {
  assert.strictEqual(classifyNativeError({ code: 'ETIMEDOUT' }).code, ERROR_CODES.TIMEOUT)
  assert.strictEqual(classifyNativeError(new Error('idle timeout while streaming')).code, ERROR_CODES.TIMEOUT)
})

// 7
test('native-routing: a model downgrade or reroute classifies as NATIVE_REROUTED', () => {
  assert.strictEqual(classifyNativeError(new Error('upstream rerouted to gpt-6.3-mini')).code, ERROR_CODES.REROUTED)
  assert.strictEqual(classifyNativeError(new Error('model downgraded to mini')).code, ERROR_CODES.REROUTED)
})

// 8
test('native-routing: an unrecognised failure stays uncoded and is never retryable', () => {
  const out = classifyNativeError(new Error('socket hang up'))
  assert.strictEqual(out.code, null)
  assert.strictEqual(out.retryable, false)
})

// 9
test('native-routing: no probe means unverified but allowed', async () => {
  const out = await verifyExecutionChannel({ channel: 'cloud', probe: null })
  assert.strictEqual(out.ok, true)
  assert.strictEqual(out.verified, false)
})

// 10
test('native-routing: a healthy probe verifies the channel', async () => {
  const out = await verifyExecutionChannel({ channel: 'cloud', probe: async () => ({ ok: true }) })
  assert.strictEqual(out.ok, true)
  assert.strictEqual(out.verified, true)
})

// 11
test('native-routing: a failing probe never dispatches to the bridge', async () => {
  const bridge = countingBridge({ ok: false, statusCode: 401, message: '401 Unauthorized' })
  const out = await verifyExecutionChannel({ channel: 'cloud', probe: () => bridge.checkHealth() })
  assert.strictEqual(out.ok, false)
  assert.strictEqual(out.code, ERROR_CODES.AUTH)
  assert.strictEqual(bridge.delegateCalls, 0)
})

// 12
test('native-routing: a thrown probe is classified, not swallowed', async () => {
  const out = await verifyExecutionChannel({
    channel: 'cloud',
    probe: async () => { const e = new Error('timed out connecting'); e.code = 'ETIMEDOUT'; throw e },
  })
  assert.strictEqual(out.ok, false)
  assert.strictEqual(out.code, ERROR_CODES.TIMEOUT)
})

// 13
test('native-routing: preflight throws coded errors for all four failure classes with zero bridge calls', async () => {
  const cases = [
    [ERROR_CODES.AUTH, async () => ({ ok: false, statusCode: 401, message: '401' })],
    [ERROR_CODES.QUOTA_EXHAUSTED, async () => ({ ok: false, statusCode: 429, message: '429' })],
    [ERROR_CODES.TIMEOUT, async () => { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; throw e }],
    [ERROR_CODES.REROUTED, async () => ({ ok: false, message: 'upstream rerouted' })],
  ]
  const bridge = countingBridge({ ok: true })
  for (const [code, probe] of cases) {
    await assert.rejects(() => preflightCloudChannel({ probe }), (err) => {
      assert.strictEqual(err.code, code)
      assert.strictEqual(err.retryable, false)
      return true
    })
  }
  assert.strictEqual(bridge.delegateCalls, 0)
})

// 14
test('native-routing: submit refuses before any bridge dispatch when the channel is down', async () => {
  const bridge = countingBridge({ ok: false, statusCode: 429, message: '429 usage limit' })
  const runner = new JobRunner({
    bridgeClient: bridge,
    jobStore: { countRunning: () => 0, getRunningIds: () => [], jobs: {} },
    settingsStore: { get: () => ({ max_concurrency: 2 }) },
    nativeRouting: { enabled: true, probe: () => bridge.checkHealth() },
  })
  await assert.rejects(() => runner.submit({ prompt: 'hello' }, { source: 'test' }), (err) => {
    assert.strictEqual(err.code, ERROR_CODES.QUOTA_EXHAUSTED)
    return true
  })
  assert.strictEqual(bridge.delegateCalls, 0)
  assert.strictEqual(runner.preparingCount, 0)
})

// 15
test('native-routing: submit keeps working when the guard is disabled', async () => {
  const bridge = countingBridge({ ok: false, statusCode: 401, message: '401' })
  const runner = new JobRunner({
    bridgeClient: bridge,
    jobStore: { countRunning: () => 0, getRunningIds: () => [], jobs: {}, create: async () => { throw new Error('stop here') } },
    settingsStore: { get: () => ({ max_concurrency: 2 }) },
    nativeRouting: { enabled: false },
  })
  await assert.rejects(() => runner.submit({ prompt: 'hello' }, { source: 'test' }))
  assert.strictEqual(bridge.delegateCalls, 0)
})

// 16
test('native-routing: formatted failures carry the code', () => {
  const text = formatNativeFailure({ code: ERROR_CODES.TIMEOUT, message: 'job idle timeout' })
  assert.match(text, /NATIVE_TIMEOUT/)
  assert.match(text, /idle timeout/)
  assert.match(text, /retryable: false/)
})

// 17
test('native-routing: an uncoded probe failure is advisory, not a false outage', async () => {
  const bridge = countingBridge({ ok: false, statusCode: 404, message: '404 not found' })
  const out = await verifyExecutionChannel({ channel: 'cloud', probe: () => bridge.checkHealth() })
  assert.strictEqual(out.ok, true)
  assert.strictEqual(out.code, null)
  assert.strictEqual(bridge.delegateCalls, 0)
})

// 18
test('native-routing: a 429 probe status is classified from the status code alone', async () => {
  const bridge = countingBridge({ ok: false, statusCode: 429 })
  const out = await verifyExecutionChannel({ channel: 'cloud', probe: () => bridge.checkHealth() })
  assert.strictEqual(out.ok, false)
  assert.strictEqual(out.code, ERROR_CODES.QUOTA_EXHAUSTED)
  assert.strictEqual(bridge.delegateCalls, 0)
})
