'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')

function reqJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : null
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: raw !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {},
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', c => { data += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(data) } catch {}
        resolve({ status: res.statusCode, text: data, json })
      })
    })
    req.on('error', reject)
    if (raw !== null) req.write(raw)
    req.end()
  })
}

test('Local Web Panel serves UI, syncs settings with MCP, streams SSE, and stays isolated from MCP port', async () => {
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "11111111111111111111111111111111"</script>')
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }))
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({ type: 'progress', text: 'UI streaming progress' }) + '\n')
        res.write(JSON.stringify({ type: 'agent', agent: { id: 'u1', path: '/root/reviewer', status: 'started', model: body.model, effort: body.effort } }) + '\n')
        setTimeout(() => {
          res.write(JSON.stringify({ type: 'agent', agent: { id: 'u1', path: '/root/reviewer', status: 'completed', model: body.model, effort: body.effort } }) + '\n')
          res.write(JSON.stringify({
            type: 'result',
            summary: '### [Subagent: reviewer]\nLooks clean.\n\n### [Summary]\nApproved.',
            changes: [],
            followup: 'dot_ui_1',
            agents: [{ id: 'u1', path: '/root/reviewer', status: 'completed', model: body.model, effort: body.effort }],
            model: body.model,
            requestedEffort: body.effort,
          }) + '\n')
          res.end()
        }, 30)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(r => mockBridge.listen(0, '127.0.0.1', r))
  const bridgePort = mockBridge.address().port
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-ui-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: true,
    uiPort: 0,
    bridgePort,
    dataDir,
  })
  const { mcpPort, uiPort } = await stack.start()

  try {
    // 1) Isolation: MCP port rejects UI endpoints
    const leakCheck = await reqJson(mcpPort, 'GET', '/api/state')
    assert.equal(leakCheck.status, 404)

    // 2) UI serves HTML/CSS/JS
    const html = await reqJson(uiPort, 'GET', '/')
    assert.equal(html.status, 200)
    assert.match(html.text, /Dot-Stack Control Panel/)
    assert.equal((await reqJson(uiPort, 'GET', '/app.js')).status, 200)
    assert.equal((await reqJson(uiPort, 'GET', '/styles.css')).status, 200)

    // 3) Connect SSE and capture live events
    const sseEvents = []
    const sseReq = http.get({ host: '127.0.0.1', port: uiPort, path: '/api/events' }, res => {
      res.setEncoding('utf8')
      res.on('data', chunk => {
        for (const m of chunk.matchAll(/^event:\s*(\S+)/gm)) {
          sseEvents.push(m[1])
        }
      })
    })

    await new Promise(r => setTimeout(r, 40))

    // 4) PATCH /api/settings immediately reflects in MCP tools/list
    const patch = await reqJson(uiPort, 'PATCH', '/api/settings', { default_effort: 'low', max_effort: 'medium' })
    assert.equal(patch.status, 200)
    assert.equal(patch.json.settings.default_effort, 'low')

    const mcpTools = await reqJson(mcpPort, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.match(mcpTools.json.result.tools[0].description, /"low"/)

    // 5) Submit job via Web Panel & wait for SSE job_done
    const sub = await reqJson(uiPort, 'POST', '/api/jobs', { prompt: 'Review UI test', count: 1 })
    assert.equal(sub.status, 202)
    assert.equal(sub.json.job.effort, 'low')

    await new Promise(r => setTimeout(r, 120))
    const detail = await reqJson(uiPort, 'GET', `/api/jobs/${sub.json.job.job_id}`)
    assert.equal(detail.json.job.status, 'done')
    assert.equal(detail.json.job.result.subagent_replies[0].role, 'reviewer')
    assert.ok(sseEvents.includes('connected'))
    assert.ok(sseEvents.includes('settings_updated'))
    assert.ok(sseEvents.includes('job_created'))
    assert.ok(sseEvents.includes('job_agent'))
    assert.ok(sseEvents.includes('job_done'))

    sseReq.destroy()
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Token Analytics (/api/stats), stranded failed-agent finalization, and job archive/delete/batch lifecycle', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-stats-'))
  const magpieStateFile = path.join(dataDir, 'codex-aeon-state.json')
  const usageHistory = [
    {
      at: new Date(Date.now() - 120 * 1000).toISOString(),
      model: 'gpt-6.3-astra',
      requestedModel: 'gpt-6.3-astra',
      requestedEffort: 'low',
      reportedStatus: 'TURN_STATUS_COMPLETED',
      durationMs: 2200,
      clientToolCalls: 2,
      agentsSeen: 0,
      inputTokens: 4000,
      cachedInputTokens: 3000,
      outputTokens: 500,
      reasoningOutputTokens: 100,
    },
  ]
  fs.writeFileSync(magpieStateFile, JSON.stringify({ usageHistory }, null, 2))

  let failNext = false
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "22222222222222222222222222222222"</script>')
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }))
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'agent',
          agent: { id: 'ag1', path: '/root/critic', status: 'started', model: body.model, effort: body.effort },
        }) + '\n')

        if (failNext) {
          setTimeout(() => {
            res.write(JSON.stringify({ type: 'error', message: 'simulated upstream stall' }) + '\n')
            res.end()
          }, 20)
          return
        }

        setTimeout(() => {
          usageHistory.push({
            at: new Date().toISOString(),
            model: body.model,
            requestedModel: body.model,
            requestedEffort: body.effort,
            reportedStatus: 'TURN_STATUS_COMPLETED',
            durationMs: 4500,
            clientToolCalls: 0,
            agentsSeen: 1,
            inputTokens: 10000,
            cachedInputTokens: 9000,
            outputTokens: 1500,
            reasoningOutputTokens: 400,
          })
          fs.writeFileSync(magpieStateFile, JSON.stringify({ usageHistory }, null, 2))
          res.write(JSON.stringify({
            type: 'result',
            summary: '### [Subagent: critic]\nSolid work.\n\n### [Summary]\nAll good.',
            changes: [],
            followup: 'dot_stats_1',
            agents: [{ id: 'ag1', path: '/root/critic', status: 'completed', model: body.model, effort: body.effort }],
            model: body.model,
            requestedEffort: body.effort,
          }) + '\n')
          res.end()
        }, 25)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(r => mockBridge.listen(0, '127.0.0.1', r))
  const bridgePort = mockBridge.address().port
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: true,
    uiPort: 0,
    bridgePort,
    dataDir,
    magpieStateFile,
  })
  const { uiPort } = await stack.start()

  try {
    // 1) Run a succeeding delegate job and verify exact OpenAI token math (no reasoning double-counting)
    const okSub = await reqJson(uiPort, 'POST', '/api/jobs', { prompt: 'Successful analytics task', effort: 'high', count: 1 })
    assert.equal(okSub.status, 202)
    const okId = okSub.json.job.job_id

    await new Promise(r => setTimeout(r, 90))
    const okDetail = await reqJson(uiPort, 'GET', `/api/jobs/${okId}`)
    assert.equal(okDetail.json.job.status, 'done')
    assert.ok(okDetail.json.job.token_usage)
    assert.equal(okDetail.json.job.token_usage.input_tokens, 10000)
    assert.equal(okDetail.json.job.token_usage.cached_input_tokens, 9000)
    assert.equal(okDetail.json.job.token_usage.output_tokens, 1500)
    assert.equal(okDetail.json.job.token_usage.visible_output_tokens, 1100)
    assert.equal(okDetail.json.job.token_usage.reasoning_tokens, 400)
    assert.equal(okDetail.json.job.token_usage.total_tokens, 11500)
    assert.equal(okDetail.json.job.token_usage.cache_hit_rate, 90)

    const statsRes = await reqJson(uiPort, 'GET', '/api/stats?window=24h')
    assert.equal(statsRes.status, 200)
    assert.equal(statsRes.json.kpis.turns, 2)
    assert.equal(statsRes.json.kpis.delegate_turns, 1)
    assert.equal(statsRes.json.kpis.v1_turns, 1)
    // v1 (4000 + 500 = 4500) + delegate (10000 + 1500 = 11500) = 16000 exact total
    assert.equal(statsRes.json.kpis.total_tokens, 16000)
    assert.equal(statsRes.json.kpis.cached_input_tokens, 12000)
    assert.equal(statsRes.json.kpis.uncached_input_tokens, 2000)
    assert.equal(statsRes.json.kpis.visible_output_tokens, 1500)
    assert.equal(statsRes.json.kpis.reasoning_tokens, 500)
    assert.equal(statsRes.json.timeline.length, 24)
    assert.equal(statsRes.json.by_effort.length, 2)

    // 2) Run a failing job that emitted a 'started' subagent and verify it is finalized to 'error' (never left as 'started')
    failNext = true
    const errSub = await reqJson(uiPort, 'POST', '/api/jobs', { prompt: 'Failing stall task', effort: 'high', count: 1 })
    const errId = errSub.json.job.job_id
    await new Promise(r => setTimeout(r, 90))

    const errDetail = await reqJson(uiPort, 'GET', `/api/jobs/${errId}`)
    assert.equal(errDetail.json.job.status, 'error')
    assert.equal(errDetail.json.job.agents.length, 1)
    assert.equal(errDetail.json.job.agents[0].status, 'error')
    assert.notEqual(errDetail.json.job.agents[0].duration_ms, null)

    // 3) Archive / filter / batch delete / single delete lifecycle
    const arch = await reqJson(uiPort, 'PATCH', `/api/jobs/${okId}`, { archived: true })
    assert.equal(arch.status, 200)
    assert.equal(arch.json.archived, true)

    const activeOnly = await reqJson(uiPort, 'GET', '/api/jobs?include_archived=false')
    assert.equal(activeOnly.json.jobs.length, 1)
    assert.equal(activeOnly.json.jobs[0].job_id, errId)

    // Batch delete failed jobs
    const batchDel = await reqJson(uiPort, 'POST', '/api/jobs/batch', { action: 'delete', filter: 'error' })
    assert.equal(batchDel.status, 200)
    assert.equal(batchDel.json.count, 1)
    assert.equal((await reqJson(uiPort, 'GET', `/api/jobs/${errId}`)).status, 404)

    // Unarchive & delete the remaining job; verify token ledger preserves historical stats
    const unarch = await reqJson(uiPort, 'PATCH', `/api/jobs/${okId}`, { archived: false })
    assert.equal(unarch.json.archived, false)
    const delOk = await reqJson(uiPort, 'DELETE', `/api/jobs/${okId}`)
    assert.equal(delOk.status, 200)
    assert.equal((await reqJson(uiPort, 'GET', '/api/jobs')).json.jobs.length, 0)

    const postDeleteStats = await reqJson(uiPort, 'GET', '/api/stats?window=24h')
    assert.equal(postDeleteStats.json.kpis.total_tokens, 16000)
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
