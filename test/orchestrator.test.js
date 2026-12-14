'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { parseInlineSubagents } = require('../src/orchestrator')

test('parseInlineSubagents extracts per-subagent efforts from natural prompts', () => {
  const p1 = '1(medium): 检查画面瑕疵日志\n2(xhigh): 从配乐和节奏客观评价整片质量'
  const r1 = parseInlineSubagents(p1)
  assert.equal(r1.length, 2)
  assert.equal(r1[0].effort, 'medium')
  assert.match(r1[0].prompt, /画面瑕疵/)
  assert.equal(r1[1].effort, 'xhigh')
  assert.match(r1[1].prompt, /配乐/)

  const p2 = '子代理1用low查拼写；子代理2用ultra审查并发安全'
  const r2 = parseInlineSubagents(p2)
  assert.equal(r2.length, 2)
  assert.equal(r2[0].effort, 'low')
  assert.equal(r2[1].effort, 'ultra')

  assert.equal(parseInlineSubagents('普通单轮问题没有分档'), null)
})

test('Local orchestrator executes parallel per-subagent efforts + synthesis and sequential pipeline', async () => {
  const recorded = []
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "33333333333333333333333333333333"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        recorded.push({ effort: body.effort, count: body.count, mode: body.mode, prompt: body.prompt })
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        const isSynth = body.prompt.includes('Consolidate the independent outputs')
        const isStage1 = body.prompt.includes('stage 1 of 2')
        const isStage2 = body.prompt.includes('stage 2 of 2')
        let summary = `Reply at effort=${body.effort}`
        let changes = []
        if (isSynth) summary = 'Final consolidated synthesis.'
        if (isStage1) {
          summary = 'Stage 1 implemented fix.'
          changes = [{ name: 'app.js', content: 'const v = 2\n' }]
        }
        if (isStage2) {
          summary = body.prompt.includes('Stage 1 implemented fix.')
            ? 'Stage 2 reviewed stage 1 output: LGTM'
            : 'Missing stage 1 context!'
        }
        res.write(JSON.stringify({
          type: 'result',
          summary,
          changes,
          followup: `dot_orch_${recorded.length}`,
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-orch-'))

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    synthesisEffort: 'low',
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
      res.on('end', () => resolve(JSON.parse(JSON.parse(data).result.content[0].text)))
    })
    req.on('error', reject)
    req.end(raw)
  })

  try {
    // 1) Parallel fan-out with distinct per-subagent efforts (medium + xhigh) + low synthesis
    const sPar = await callTool('dot_delegate_async', {
      prompt: '分两路审片',
      strategy: 'parallel',
      subagents: [
        { role: 'visual_qc', prompt: '复核画面瑕疵', effort: 'medium', mode: 'readonly' },
        { role: 'editorial', prompt: '评估整片质量', effort: 'xhigh', mode: 'readonly' },
      ],
    })
    assert.equal(sPar.strategy, 'parallel')
    const dPar = await callTool('dot_job', { job_id: sPar.job_id, wait_seconds: 5 })
    assert.equal(dPar.status, 'done')
    assert.equal(dPar.result.subagent_replies.length, 2)
    assert.equal(dPar.result.subagent_replies[0].effort, 'medium')
    assert.equal(dPar.result.subagent_replies[1].effort, 'xhigh')
    assert.equal(dPar.result.consolidated_summary, 'Final consolidated synthesis.')
    const effortsSent = recorded.map(r => r.effort).sort()
    assert.deepEqual(effortsSent, ['low', 'medium', 'xhigh'])

    // 2) Sequential pipeline passing stage 1 output & file changes into stage 2
    recorded.length = 0
    const sPipe = await callTool('dot_delegate_async', {
      prompt: '实现修复并独立复核',
      strategy: 'pipeline',
      files: [{ name: 'app.js', content: 'const v = 1\n' }],
      subagents: [
        { role: 'implementer', prompt: '修复 v 的值', effort: 'xhigh', mode: 'workspace_write' },
        { role: 'reviewer', prompt: '复核改动', effort: 'medium', mode: 'readonly' },
      ],
    })
    const dPipe = await callTool('dot_job', { job_id: sPipe.job_id, wait_seconds: 5 })
    assert.equal(dPipe.status, 'done')
    assert.equal(recorded.length, 2)
    assert.equal(recorded[0].effort, 'xhigh')
    assert.equal(recorded[1].effort, 'medium')
    assert.match(dPipe.result.subagent_replies[1].content, /LGTM/)
    assert.equal(dPipe.result.diffs.length, 1)
    assert.match(dPipe.result.diffs[0].unified_diff, /-const v = 1\n\+const v = 2/)
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
