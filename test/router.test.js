'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const {
  inferSubagentCount,
  inferTaskMode,
  findMatchingConversation,
  advanceStaleFollowup,
} = require('../src/router')

test('inferSubagentCount detects Chinese/English subagent counts and numbered tasks', () => {
  assert.equal(inferSubagentCount('开两个子代理，1：画面瑕疵目前还有问题吗？2：评价片子质量', 1), 2)
  assert.equal(inferSubagentCount('派 3 个子代理分别看架构、安全、性能', undefined), 3)
  assert.equal(inferSubagentCount('Run 4 subagents on this repo', undefined), 4)
  assert.equal(inferSubagentCount('1. 查并发 2. 查内存 3. 查超时', undefined), 3)
  assert.equal(inferSubagentCount('帮我看看这个函数', 3), 3)
  assert.equal(inferSubagentCount('帮我看看这个函数', undefined), 2)
})

test('inferTaskMode respects files and review/edit intent', () => {
  assert.equal(inferTaskMode('改一下代码', [], 'workspace_write'), 'readonly')
  assert.equal(inferTaskMode('帮我修改这段代码并输出 diff', [{ name: 'a.js', content: '1' }], undefined), 'workspace_write')
  assert.equal(inferTaskMode('看看画面瑕疵还有问题吗', [{ name: 'a.log', content: '1' }], 'workspace_write'), 'readonly')
})

test('findMatchingConversation matches by session, file fingerprint, and continuation cues', () => {
  const now = new Date().toISOString()
  const jobs = [
    {
      id: 'j-video',
      status: 'done',
      createdAt: now,
      finishedAt: now,
      prompt: '检查视频画面瑕疵和配乐节奏',
      args: {
        model: 'gpt-6.3-astra',
        session: 'evening-video',
        filesMeta: [{ name: 'Evening-Director.ar.srt', bytes: 100 }, { name: 'verify.py', bytes: 50 }, { name: 'timeline.txt', bytes: 80 }],
      },
      result: { followup: 'dot_video_1', summary: '画面瑕疵已修复' },
    },
    {
      id: 'j-other',
      status: 'done',
      createdAt: now,
      finishedAt: now,
      prompt: '审查认证中间件',
      args: { model: 'gpt-6.3-astra', session: 'auth', filesMeta: [{ name: 'auth.ts', bytes: 50 }] },
      result: { followup: 'dot_auth_1', summary: 'ok' },
    },
  ]

  // Match by files fingerprint
  const byFiles = findMatchingConversation({
    prompt: '再看下这个片子',
    files: [{ name: 'Evening-Director.ar.srt', content: 'x' }, { name: 'timeline.txt', content: 'y' }],
    model: 'gpt-6.3-astra',
    jobs,
  })
  assert.equal(byFiles?.followup, 'dot_video_1')
  assert.match(byFiles?.reason, /^files/)

  // Match by session tag
  const bySession = findMatchingConversation({
    prompt: '补充一点',
    files: [],
    model: 'gpt-6.3-astra',
    session: 'auth',
    jobs,
  })
  assert.equal(bySession?.followup, 'dot_auth_1')

  // Advance stale followup chain
  const adv = advanceStaleFollowup('dot_old', [
    { id: 'c1', status: 'done', finishedAt: now, args: { followup: 'dot_old' }, result: { followup: 'dot_new' } },
  ])
  assert.equal(adv.followup, 'dot_new')
  assert.equal(adv.advancedFrom, 'dot_old')
})

test('Auto count, default Diff mode, auto original-conversation routing, and expired followup recovery', async () => {
  const seenCalls = []
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "22222222222222222222222222222222"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        seenCalls.push(body)
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        // Reject explicit expired followup once to verify seamless local-recap recovery
        if (body.followup === 'dot_expired_chain') {
          res.write(JSON.stringify({ type: 'error', message: '上次任务不可用，请新建任务' }) + '\n')
          return res.end()
        }
        const newFollowup = `dot_turn_${seenCalls.length}`
        res.write(JSON.stringify({
          type: 'result',
          summary: `### [Subagent: qc]\nDone turn ${seenCalls.length}\n\n### [Summary]\nSummary ${seenCalls.length}`,
          changes: [],
          followup: newFollowup,
          agents: [{ id: `ag-${seenCalls.length}`, path: '/root/qc', status: 'completed', model: body.model, effort: body.effort }],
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-router-'))

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    defaultEffort: 'xhigh',
    defaultCount: 'auto',
    defaultMode: 'workspace_write',
    panelOverride: true,
    autoMatchSession: true,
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
    // 1) Auto count=2 from prompt, effort locked to xhigh by panel, mode defaults to workspace_write (Diff) because files attached
    const s1 = await callTool('dot_delegate_async', {
      prompt: '开两个子代理，1：画面瑕疵还有问题吗？2：评价视频质量',
      effort: 'low',
      files: [{ name: 'Evening-Director.ar.srt', content: 'sub' }, { name: 'verify.py', content: 'print(1)' }],
    })
    assert.equal(s1.effort, 'xhigh')
    assert.equal(s1.count, 2)
    assert.equal(s1.mode, 'workspace_write')
    const d1 = await callTool('dot_job', { job_id: s1.job_id, wait_seconds: 5 })
    assert.equal(d1.status, 'done')
    assert.equal(d1.followup, 'dot_turn_1')

    // 2) Second call with overlapping files (no followup passed) -> auto-matches dot_turn_1!
    const s2 = await callTool('dot_delegate_async', {
      prompt: '再检查一下配乐节奏',
      files: [{ name: 'Evening-Director.ar.srt', content: 'sub' }, { name: 'verify.py', content: 'print(1)' }],
    })
    assert.equal(s2.parent_followup, 'dot_turn_1')
    assert.match(s2.matched_session_reason, /^files/)
    const d2 = await callTool('dot_job', { job_id: s2.job_id, wait_seconds: 5 })
    assert.equal(d2.status, 'done')

    // 3) Expired followup rejected by upstream -> transparently retried without failing!
    const s3 = await callTool('dot_delegate_async', {
      prompt: '继续上一轮排查',
      followup: 'dot_expired_chain',
    })
    const d3 = await callTool('dot_job', { job_id: s3.job_id, wait_seconds: 5 })
    assert.equal(d3.status, 'done')
    assert.ok(d3.followup.startsWith('dot_turn_'))
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
