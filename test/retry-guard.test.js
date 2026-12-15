'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { isRetriableFailure, classifyNativeError, ERROR_CODES } = require('../src/native-routing')

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dot-stack-${tag}-`))
}

function makeBridge(delegateImpl) {
  const calls = []
  const bridge = {
    calls,
    checkHealth: async () => ({ ok: true }),
    delegateStream: async (payload, opts) => {
      calls.push(payload)
      return delegateImpl(payload, calls.length)
    },
  }
  return bridge
}

async function waitTerminal(jobRunner, jobId, ms = 4000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const job = jobRunner.jobStore.get(jobId)
    if (job && ['done', 'error', 'cancelled'].includes(job.status)) return job
    await new Promise(r => setTimeout(r, 15))
  }
  return jobRunner.jobStore.get(jobId)
}

function okResult(model, { followup = 'dot_next', agents } = {}) {
  return {
    summary: `Executed on ${model}`,
    changes: [],
    followup,
    agents: agents || [{ id: 'ag_1', path: '/root/analyst', status: 'completed', model, effort: 'high' }],
    model,
  }
}

// ---- Unit: isRetriableFailure semantics ----
test('retry-guard: the four coded failure classes are never retriable', () => {
  assert.equal(isRetriableFailure(Object.assign(new Error('429 Too Many Requests: usage limit'), { statusCode: 429 })), false)
  assert.equal(isRetriableFailure(Object.assign(new Error('Unauthorized'), { statusCode: 401 })), false)
  assert.equal(isRetriableFailure(Object.assign(new Error('Forbidden'), { statusCode: 403 })), false)
  assert.equal(isRetriableFailure(Object.assign(new Error('idle timeout'), { code: 'ETIMEDOUT' })), false)
  assert.equal(isRetriableFailure(new Error('model rerouted to backup account')), false)
  // codes are stable
  assert.equal(classifyNativeError(Object.assign(new Error('x'), { statusCode: 429 })).code, ERROR_CODES.QUOTA_EXHAUSTED)
  assert.equal(classifyNativeError(Object.assign(new Error('x'), { statusCode: 401 })).code, ERROR_CODES.AUTH)
})

test('retry-guard: an uncoded failure (incl. an expired followup) stays recoverable', () => {
  assert.equal(isRetriableFailure(new Error('some unclassified bridge hiccup')), true)
  assert.equal(isRetriableFailure(new Error('上次任务不可用，请新建任务')), true)
  assert.equal(isRetriableFailure(null), true)
})

// ---- Integration: coded failures spend exactly one delegate call ----
for (const [label, err, code] of [
  ['429 quota', Object.assign(new Error('429 Too Many Requests: usage limit reached'), { statusCode: 429 }), ERROR_CODES.QUOTA_EXHAUSTED],
  ['401 auth', Object.assign(new Error('Unauthorized: token invalid'), { statusCode: 401 }), ERROR_CODES.AUTH],
]) {
  test(`retry-guard: ${label} fails fast with one delegate call and a stable error_code`, async () => {
    const calls = []
    const bridge = {
      checkHealth: async () => ({ ok: true }),
      delegateStream: async () => { calls.push(1); throw err },
    }
    const stack = createDotStack({
      skipDotEnv: true,
      mcpPort: 0,
      uiEnabled: false,
      bridgeClient: bridge,
      nativeRouting: { enabled: false },
      dataDir: tmpDir('retry-coded'),
    })
    const job = await stack.jobRunner.submit({ prompt: '整理一下这个模块的返回码', mode: 'readonly' }, { source: 'test' })
    const done = await waitTerminal(stack.jobRunner, job.id)
    assert.equal(calls.length, 1, 'coded failure must not be resent')
    assert.equal(done.status, 'error')
    assert.equal(done.error_code, code)
    const formatted = stack.jobRunner.formatJob(done)
    assert.equal(formatted.error_code, code)
    assert.equal(formatted.error, err.message)
  })
}

// ---- Integration: anti-downgrade retry is OFF by default (one call) ----
test('retry-guard: default settings surface a downgrade without a second paid retry', async () => {
  const calls = []
  const bridge = {
    checkHealth: async () => ({ ok: true }),
    delegateStream: async () => { calls.push(1); return okResult('gpt-5.6-luna') },
  }
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgeClient: bridge,
    nativeRouting: { enabled: false },
    dataDir: tmpDir('retry-dg-off'),
  })
  const job = await stack.jobRunner.submit({ prompt: '第二轮继续深入分析', mode: 'readonly' }, { source: 'test' })
  const done = await waitTerminal(stack.jobRunner, job.id)
  assert.equal(calls.length, 1, 'downgrade retry defaults off -> exactly one delegate call')
  assert.equal(done.status, 'done')
  const dg = stack.jobRunner.formatJob(done).model_downgrade
  assert.equal(dg.downgraded, true)
  assert.equal(dg.quarantined, true)
  assert.equal(dg.retried, false)
  assert.equal(stack.jobRunner.formatJob(done).followup, null)
})

// ---- Integration: explicit opt-in still retries once ----
test('retry-guard: antiDowngradeRetry:true keeps the single clean retry', async () => {
  const calls = []
  const bridge = {
    checkHealth: async () => ({ ok: true }),
    delegateStream: async () => { calls.push(1); return okResult(calls.length === 1 ? 'gpt-5.6-luna' : 'gpt-6.3-astra') },
  }
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgeClient: bridge,
    nativeRouting: { enabled: false },
    antiDowngradeRetry: true,
    dataDir: tmpDir('retry-dg-on'),
  })
  const job = await stack.jobRunner.submit({ prompt: '第二轮继续深入分析', mode: 'readonly' }, { source: 'test' })
  const done = await waitTerminal(stack.jobRunner, job.id)
  assert.equal(calls.length, 2, 'opt-in downgrade retry performs exactly one extra call')
  assert.equal(done.status, 'done')
  const dg = stack.jobRunner.formatJob(done).model_downgrade
  assert.equal(dg.recovered, true)
  assert.equal(dg.recovered_from, 'gpt-5.6-luna')
})
