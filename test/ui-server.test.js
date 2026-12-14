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
