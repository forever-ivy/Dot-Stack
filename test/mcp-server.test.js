'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')

function postJson(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
      },
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', c => { data += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(data) } catch {}
        resolve({ status: res.statusCode, body: data, json })
      })
    })
    req.on('error', reject)
    req.write(raw)
    req.end()
  })
}

function mcpToolCall(port, name, args = {}) {
  return postJson(port, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }).then(r => {
    assert.equal(r.status, 200)
    const text = r.json.result.content[0].text
    return { isError: Boolean(r.json.result.isError), data: JSON.parse(text) }
  })
}

function createMockBridge(handler) {
  let currentToken = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  let tokenFetches = 0
  const abortedRequests = []

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/index.html') {
      tokenFetches++
      res.writeHead(200, { 'Content-Type': 'text/html' })
      return res.end(`<script>const UI_TOKEN = "${currentToken}"</script>`)
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }))
    }
    if (req.method === 'POST' && req.url === '/api/ui/delegate') {
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', c => { raw += c })
      req.on('end', () => {
        if (req.headers['x-ui-token'] !== currentToken) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: 'Invalid UI token' }))
        }
        const body = JSON.parse(raw)
        res.on('close', () => {
          if (!res.writableEnded) abortedRequests.push(body)
        })
        handler(body, res, { setToken: t => { currentToken = t } })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  return {
    server,
    setToken: t => { currentToken = t },
    getTokenFetches: () => tokenFetches,
    getAbortedRequests: () => abortedRequests,
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    async stop() {
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function waitForJobDone(port, jobId, expectedStatuses = ['done', 'error', 'cancelled']) {
  for (let i = 0; i < 80; i++) {
    const r = await mcpToolCall(port, 'dot_job', { job_id: jobId })
    if (expectedStatuses.includes(r.data.status)) return r.data
    await new Promise(res => setTimeout(res, 25))
  }
  throw new Error('Timed out waiting for job ' + jobId)
}

test('End-to-end MCP streaming, 403 uiToken refresh, followup, diffs, config clamping, cancel, concurrency & 413', async () => {
  const receivedPayloads = []
  let modeBehavior = 'normal'

  const mock = createMockBridge((body, res) => {
    receivedPayloads.push(body)
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })

    if (modeBehavior === 'hang') {
      res.write(JSON.stringify({ type: 'agent', agent: { id: 'ag-hang', path: '/root/stuck', status: 'started', model: body.model, effort: body.effort } }) + '\n')
      return // Never closes: tests cancel & idle timeout
    }

    if (modeBehavior === 'workspace_write') {
      res.write(JSON.stringify({ type: 'progress', text: 'Working on patch...' }) + '\n')
      setTimeout(() => {
        res.write(JSON.stringify({
          type: 'result',
          summary: '### [Subagent: impl]\nUpdated value to 2.\n\n### [Summary]\nChanged a=1 to a=2.',
          changes: [{ name: 'demo.js', content: 'const a = 2\n' }],
          followup: 'dot_followup_ws_1',
          agents: [{ id: 'a1', path: '/root/impl', status: 'completed', model: body.model, effort: body.effort }],
          model: body.model,
          requestedEffort: body.effort,
        }) + '\n')
        res.end()
      }, 30)
      return
    }

    // Normal streaming flow
    res.write(JSON.stringify({ type: 'progress', text: 'Spawning 2 subagents' }) + '\n')
    res.write(JSON.stringify({ type: 'agent', agent: { id: 'a1', path: '/root/arch', status: 'started', model: body.model, effort: body.effort } }) + '\n')
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return
      res.write(JSON.stringify({ type: 'agent', agent: { id: 'a1', path: '/root/arch', status: 'completed', model: body.model, effort: body.effort } }) + '\n')
      res.write(JSON.stringify({
        type: 'result',
        summary: '### [Subagent: arch]\nArchitecture looks solid.\n\n### [Summary]\nAll good.',
        changes: [],
        followup: 'dot_chain_001',
        agents: [{ id: 'a1', path: '/root/arch', status: 'completed', model: body.model, effort: body.effort }],
        model: body.model,
        requestedEffort: body.effort,
      }) + '\n')
      res.end()
    }, 40)
  })

  const bridgePort = await mock.start()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-mcp-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    maxConcurrency: 1,
    maxBodyBytes: 4096,
    jobTimeoutMs: 5000,
    idleTimeoutMs: 5000,
  })
  const { mcpPort } = await stack.start()

  try {
    // 1) Non-/mcp routes must return 404
    const rootRes = await postJson(mcpPort, '/', {})
    assert.equal(rootRes.status, 404)

    // 2) tools/list exposes all 6 tools
    const listRes = await postJson(mcpPort, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const toolNames = listRes.json.result.tools.map(t => t.name)
    assert.deepEqual(toolNames, ['dot_delegate_async', 'dot_job', 'dot_apply', 'dot_revert', 'dot_jobs', 'dot_cancel', 'dot_config', 'dot_capabilities'])

    // 3) Panel override (default true): caller's effort/count are overridden by panel settings!
    await mcpToolCall(mcpPort, 'dot_config', { default_effort: 'low', default_count: 3, panel_override: true })
    const subOverride = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'Panel override test', effort: 'ultra', count: 1 })
    assert.equal(subOverride.data.effort, 'low')
    assert.equal(subOverride.data.count, 3)
    assert.equal(subOverride.data.panel_overridden, true)

    // Test dot_job long-poll wait_seconds: returns as soon as job finishes (~40ms) without waiting full 5s
    const t0 = Date.now()
    const longPollDone = await mcpToolCall(mcpPort, 'dot_job', { job_id: subOverride.data.job_id, wait_seconds: 5 })
    const waitedMs = Date.now() - t0
    assert.equal(longPollDone.data.status, 'done')
    assert.ok(waitedMs < 2000, `Expected early return on job completion, waited ${waitedMs}ms`)

    // 4) Disable panel_override to test per-call effort + max_effort clamping
    const cfg = await mcpToolCall(mcpPort, 'dot_config', { default_effort: 'medium', max_effort: 'high', default_count: 2, panel_override: false })
    assert.equal(cfg.data.settings.default_effort, 'medium')
    assert.equal(cfg.data.settings.max_effort, 'high')
    assert.equal(cfg.data.settings.panel_override, false)

    // Request ultra -> clamped to high!
    const sub1 = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'Check architecture', effort: 'ultra', count: 2 })
    assert.equal(sub1.data.effort, 'high')
    assert.equal(sub1.data.requested_effort, 'ultra')
    assert.equal(sub1.data.effort_clamped, true)

    const done1 = await waitForJobDone(mcpPort, sub1.data.job_id)
    assert.equal(done1.status, 'done')
    assert.equal(done1.followup, 'dot_chain_001')
    assert.equal(done1.progress.length, 1)
    assert.equal(done1.result.subagent_replies.length, 1)
    assert.equal(done1.result.subagent_replies[0].role, 'arch')

    // 5) Simulate bridge restart rotating UI_TOKEN -> auto 403 refresh & followup pass-through
    mock.setToken('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    const sub2 = await mcpToolCall(mcpPort, 'dot_delegate_async', {
      prompt: 'Follow up question',
      followup: 'dot_chain_001',
    })
    assert.equal(sub2.data.effort, 'medium') // uses runtime default_effort
    const done2 = await waitForJobDone(mcpPort, sub2.data.job_id)
    assert.equal(done2.status, 'done')
    assert.equal(receivedPayloads[receivedPayloads.length - 1].followup, 'dot_chain_001')
    assert.ok(mock.getTokenFetches() >= 2)

    // 6) workspace_write generates unified diff + include_full_content=false strips raw text
    modeBehavior = 'workspace_write'
    const sub3 = await mcpToolCall(mcpPort, 'dot_delegate_async', {
      prompt: 'Update a',
      mode: 'workspace_write',
      files: [{ name: 'demo.js', content: 'const a = 1\n' }],
    })
    const done3 = await waitForJobDone(mcpPort, sub3.data.job_id)
    assert.equal(done3.result.diffs.length, 1)
    assert.match(done3.result.diffs[0].unified_diff, /-const a = 1\n\+const a = 2/)

    const compact3 = await mcpToolCall(mcpPort, 'dot_job', { job_id: sub3.data.job_id, include_full_content: false })
    assert.equal(compact3.data.result.changes[0].content, undefined)
    assert.equal(compact3.data.result.changes[0].name, 'demo.js')

    // 7) Concurrency limit + dot_cancel aborting upstream connection
    modeBehavior = 'hang'
    const subHang = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'Will hang' })
    await new Promise(r => setTimeout(r, 30))

    // Second concurrent job rejected because maxConcurrency=1
    const subBlocked = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'Should be blocked' })
    assert.equal(subBlocked.isError, true)
    assert.match(subBlocked.data.error, /Concurrency limit reached/)

    // Cancel running job
    const cancelRes = await mcpToolCall(mcpPort, 'dot_cancel', { job_id: subHang.data.job_id })
    assert.equal(cancelRes.data.ok, true)
    const cancelledJob = await waitForJobDone(mcpPort, subHang.data.job_id, ['cancelled'])
    assert.equal(cancelledJob.status, 'cancelled')
    await new Promise(r => setTimeout(r, 30))
    assert.equal(mock.getAbortedRequests().length, 1)

    // 8) Oversized payload returns 413
    const bigRes = await postJson(mcpPort, '/mcp', 'x'.repeat(5000))
    assert.equal(bigRes.status, 413)
  } finally {
    await stack.stop()
    await mock.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Idle stall timeout and wall-clock hard timeout abort stalled upstream', async () => {
  const mock = createMockBridge((body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    if (body.prompt.includes('HARD')) {
      // Emit periodic heartbeats faster than idle timeout so only wall-clock hard timeout fires
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(iv)
        res.write(JSON.stringify({ type: 'progress', text: 'still working...' }) + '\n')
      }, 60)
      res.on('close', () => clearInterval(iv))
    }
    // Otherwise stay silent so idle timeout fires
  })

  const bridgePort = await mock.start()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-timeout-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    jobTimeoutMs: 350,
    idleTimeoutMs: 140,
  })
  const { mcpPort } = await stack.start()

  try {
    const idleSub = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'IDLE_TEST' })
    const idleDone = await waitForJobDone(mcpPort, idleSub.data.job_id, ['error'])
    assert.match(idleDone.error, /stalled/i)

    const hardSub = await mcpToolCall(mcpPort, 'dot_delegate_async', { prompt: 'HARD_TEST' })
    const hardDone = await waitForJobDone(mcpPort, hardSub.data.job_id, ['error'])
    assert.match(hardDone.error, /hard timeout/i)
  } finally {
    await stack.stop()
    await mock.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
