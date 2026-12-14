'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { scaleEffort, resolvePreset } = require('../src/presets')

test('scaleEffort scales relative to main effort and obeys maxEffort cap', () => {
  assert.equal(scaleEffort('xhigh', -1), 'high')
  assert.equal(scaleEffort('high', -1), 'medium')
  assert.equal(scaleEffort('low', -1), 'low')
  assert.equal(scaleEffort('ultra', 0, 'high'), 'high')
})

test('resolvePreset loads built-in and custom presets with relative effort scaling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-presets-'))
  try {
    const customFile = path.join(dir, 'presets.json')
    fs.writeFileSync(customFile, JSON.stringify({
      custom_sec: {
        label: '安全核查',
        strategy: 'parallel',
        subagents: [
          { role: 'auth', effortDelta: -1, mode: 'readonly', instruction: 'Check auth' },
          { role: 'xss', effortDelta: 0, mode: 'readonly', instruction: 'Check xss' },
        ],
      },
    }))

    const builtIn = resolvePreset('implement', {
      prompt: 'Fix timeout bug',
      mainEffort: 'xhigh',
      maxEffort: null,
      model: 'gpt-6.3-astra',
      defaultMode: 'workspace_write',
      hasFiles: true,
      hasEditableFiles: true,
      hasMedia: false,
      presetsFile: customFile,
    })
    assert.equal(builtIn.strategy, 'pipeline')
    assert.equal(builtIn.subagents[0].effort, 'xhigh')
    assert.equal(builtIn.subagents[0].mode, 'workspace_write')
    assert.equal(builtIn.subagents[1].effort, 'high')
    assert.equal(builtIn.subagents[1].mode, 'readonly')

    const custom = resolvePreset('custom_sec', {
      prompt: 'Audit',
      mainEffort: 'high',
      maxEffort: null,
      model: 'gpt-6.3-astra',
      defaultMode: 'readonly',
      hasFiles: false,
      hasEditableFiles: false,
      hasMedia: false,
      presetsFile: customFile,
    })
    assert.equal(custom.subagents[0].effort, 'medium')
    assert.equal(custom.subagents[1].effort, 'high')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createDotStack rejects non-loopback mcpHost by default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-guard-'))
  try {
    assert.throws(
      () => createDotStack({ skipDotEnv: true, mcpHost: '0.0.0.0', dataDir: dir }),
      /non-loopback/i,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('End-to-end local workspace_root + implement preset + lean dot_job + dot_apply with sha256 guard', async () => {
  const recordedCalls = []
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "44444444444444444444444444444444"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        recordedCalls.push({ effort: body.effort, mode: body.mode, files: body.files.map(f => f.name) })
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        const isStage1 = body.mode === 'workspace_write'
        res.write(JSON.stringify({
          type: 'result',
          summary: isStage1 ? 'Updated counter to 42.' : 'Independent review passed.',
          changes: isStage1 ? [{ name: 'counter.js', content: 'module.exports = { count: 42 }\n' }] : [],
          followup: `dot_v2_${recordedCalls.length}`,
          agents: [],
          model: body.model,
          requestedEffort: body.effort,
        }) + '\n')
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(r => mockBridge.listen(0, '127.0.0.1', r))
  const bridgePort = mockBridge.address().port
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-ws-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-v2-'))

  fs.writeFileSync(path.join(ws, 'counter.js'), 'module.exports = { count: 1 }\n')
  fs.writeFileSync(path.join(ws, 'README.txt'), 'Do not edit me\n')

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    defaultEffort: 'xhigh',
  })
  const { mcpPort } = await stack.start()

  const callTool = (name, args) => new Promise((resolve, reject) => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const req = http.request({
      host: '127.0.0.1', port: mcpPort, path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) },
    }, res => {
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => {
        const parsed = JSON.parse(data)
        resolve({ isError: Boolean(parsed.result.isError), data: JSON.parse(parsed.result.content[0].text) })
      })
    })
    req.on('error', reject)
    req.end(raw)
  })

  try {
    // 1) Submit via workspace_root + editable_paths + readonly_paths + preset='implement'
    const sub = await callTool('dot_delegate_async', {
      prompt: 'Change count from 1 to 42',
      workspace_root: ws,
      editable_paths: ['counter.js'],
      readonly_paths: ['README.txt'],
      preset: 'implement',
    })
    assert.equal(sub.isError, false)
    assert.equal(sub.data.preset, 'implement')
    assert.equal(sub.data.strategy, 'pipeline')
    assert.equal(sub.data.packing_report.editable_count, 1)
    assert.equal(sub.data.packing_report.readonly_count, 1)

    // 2) Wait via dot_job -> verify Stage 1 used xhigh, Stage 2 scaled down to high, and changes[] omitted full text by default!
    const done = await callTool('dot_job', { job_id: sub.data.job_id, wait_seconds: 5 })
    assert.equal(done.data.status, 'done')
    assert.equal(done.data.can_apply, true)
    assert.equal(recordedCalls[0].effort, 'xhigh')
    assert.equal(recordedCalls[1].effort, 'high')
    assert.equal(done.data.result.changes[0].content, undefined)
    assert.match(done.data.result.diffs[0].unified_diff, /-module\.exports = \{ count: 1 \}\n\+module\.exports = \{ count: 42 \}/)

    // 3) dry_run does not touch disk
    const dry = await callTool('dot_apply', { job_id: sub.data.job_id, dry_run: true })
    assert.equal(dry.isError, false)
    assert.equal(dry.data.dry_run, true)
    assert.equal(fs.readFileSync(path.join(ws, 'counter.js'), 'utf8'), 'module.exports = { count: 1 }\n')

    // 4) Real dot_apply writes atomically to disk
    const applied = await callTool('dot_apply', { job_id: sub.data.job_id })
    assert.equal(applied.isError, false)
    assert.equal(fs.readFileSync(path.join(ws, 'counter.js'), 'utf8'), 'module.exports = { count: 42 }\n')

    // 5) Subsequent external edit triggers sha256 conflict protection unless force=true
    fs.writeFileSync(path.join(ws, 'counter.js'), 'module.exports = { count: 999 }\n')
    const conflict = await callTool('dot_apply', { job_id: sub.data.job_id })
    assert.equal(conflict.isError, true)
    assert.match(conflict.data.error, /changed since job submission/i)

    const forced = await callTool('dot_apply', { job_id: sub.data.job_id, force: true })
    assert.equal(forced.isError, false)
    assert.equal(fs.readFileSync(path.join(ws, 'counter.js'), 'utf8'), 'module.exports = { count: 42 }\n')
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
