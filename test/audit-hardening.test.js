'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { findMatchingConversation } = require('../src/router')
const { JobStore } = require('../src/job-store')
const { main: cliMain } = require('../bin/dot-cli')

function rawHttp({ port, method = 'POST', urlPath = '/mcp', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers }
    if (body !== null && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body)
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: reqHeaders,
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', c => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

test('P0: MCP and UI reject cross-origin browser CSRF, DNS rebinding Host, and text/plain form posts', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-p0-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: true,
    uiPort: 0,
    dataDir,
  })
  const { mcpPort, uiPort } = await stack.start()
  const rpcBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })

  try {
    // 1) DNS rebinding Host rejected on both MCP and UI
    const rebindMcp = await rawHttp({
      port: mcpPort,
      headers: { Host: 'evil-rebind.attacker.com:14327', 'Content-Type': 'application/json' },
      body: rpcBody,
    })
    assert.equal(rebindMcp.status, 403)

    const rebindUi = await rawHttp({
      port: uiPort,
      method: 'GET',
      urlPath: '/api/state',
      headers: { Host: 'evil-rebind.attacker.com:14328' },
    })
    assert.equal(rebindUi.status, 403)

    // 2) Cross-origin browser Origin rejected on MCP and UI
    const crossOriginMcp = await rawHttp({
      port: mcpPort,
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: rpcBody,
    })
    assert.equal(crossOriginMcp.status, 403)

    const optMcp = await rawHttp({
      port: mcpPort,
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    })
    assert.equal(optMcp.status, 403)
    assert.equal(optMcp.headers['access-control-allow-origin'], undefined)

    // 3) Simple text/plain form-CSRF rejected (415) on mutating endpoints
    const textPlainUi = await rawHttp({
      port: uiPort,
      method: 'POST',
      urlPath: '/api/settings',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ default_effort: 'ultra' }),
    })
    assert.equal(textPlainUi.status, 415)

    // 4) Legitimate local non-browser MCP client (no Origin, loopback Host, JSON Content-Type) succeeds
    const validLocalMcp = await rawHttp({
      port: mcpPort,
      headers: { 'Content-Type': 'application/json' },
      body: rpcBody,
    })
    assert.equal(validLocalMcp.status, 200)
  } finally {
    await stack.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('P1: findMatchingConversation blocks cross-repo false positives on synthetic files and workspace_root', () => {
  const now = new Date().toISOString()
  const jobs = [
    {
      id: 'repo-a-job',
      status: 'done',
      createdAt: now,
      finishedAt: now,
      workspaceRoot: '/tmp/project-alpha',
      prompt: '审查仓库改动',
      args: {
        model: 'gpt-6.3-astra',
        session: 'review',
        sourcePaths: ['src/alpha.js'],
        filesMeta: [
          { name: 'git_diff.patch', bytes: 200 },
          { name: 'repo_map.txt', bytes: 400 },
          { name: 'context_bundle.txt', bytes: 800 },
        ],
      },
      result: { followup: 'dot_alpha_1', summary: 'Alpha summary' },
    },
  ]

  // Different workspaceRoot must NEVER match even if synthetic filenames AND session tag collide
  const crossRepo = findMatchingConversation({
    prompt: '继续审查仓库改动',
    workspaceRoot: '/tmp/project-beta',
    session: 'review',
    sourcePaths: ['src/beta.js'],
    files: [
      { name: 'git_diff.patch', content: 'x' },
      { name: 'repo_map.txt', content: 'y' },
      { name: 'context_bundle.txt', content: 'z' },
    ],
    model: 'gpt-6.3-astra',
    jobs,
  })
  assert.equal(crossRepo, null)

  // Synthetic filenames alone (without real source file overlap) must NOT trigger file-overlap match
  const syntheticOnly = findMatchingConversation({
    prompt: '看看另一个模块',
    files: [
      { name: 'git_diff.patch', content: 'x' },
      { name: 'repo_map.txt', content: 'y' },
    ],
    model: 'gpt-6.3-astra',
    jobs: [{ ...jobs[0], workspaceRoot: null, args: { ...jobs[0].args, sourcePaths: [] } }],
  })
  assert.equal(syntheticOnly, null)

  // Same workspaceRoot + bundled readonly sourcePaths still matches accurately!
  const sameRepoBundled = findMatchingConversation({
    prompt: '再看下 alpha 模块',
    workspaceRoot: '/tmp/project-alpha',
    sourcePaths: ['src/alpha.js'],
    files: [{ name: 'context_bundle.txt', content: 'bundled' }],
    model: 'gpt-6.3-astra',
    jobs,
  })
  assert.equal(sameRepoBundled?.followup, 'dot_alpha_1')
})

test('P1 & P2: Editable scope filtering, orchestrator expired followup recap, dot-cli apply v2, and upstream stream throttling', async () => {
  let activeStreams = 0
  let peakStreams = 0
  const seenPrompts = []

  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "55555555555555555555555555555555"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        if (body.followup === 'dot_prev_turn') {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          res.write(JSON.stringify({ type: 'error', message: '上次任务不可用，请新建任务' }) + '\n')
          return res.end()
        }

        seenPrompts.push(body.prompt)
        activeStreams++
        peakStreams = Math.max(peakStreams, activeStreams)

        setTimeout(() => {
          activeStreams--
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          // Simulate upstream accidentally returning a change to readonly ref.js alongside editable target.js
          const changes = body.mode === 'workspace_write'
            ? [
                { name: 'target.js', content: 'module.exports = "fixed"\n' },
                { name: 'ref.js', content: 'HACKED READONLY\n' },
              ]
            : []
          res.write(JSON.stringify({
            type: 'result',
            summary: 'Applied fix cleanly.',
            changes,
            followup: `dot_ok_${seenPrompts.length}`,
            agents: [],
            model: body.model,
            requestedEffort: body.effort,
          }) + '\n')
          res.end()
        }, 35)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(r => mockBridge.listen(0, '127.0.0.1', r))
  const bridgePort = mockBridge.address().port
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-p12-ws-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-p12-data-'))
  fs.writeFileSync(path.join(ws, 'target.js'), 'module.exports = "old"\n')
  fs.writeFileSync(path.join(ws, 'ref.js'), 'module.exports = "readonly"\n')

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    maxConcurrency: 1, // maxUpstreamStreams = max(2, min(4, 1*2)) = 2
  })
  const { mcpPort } = await stack.start()

  const callTool = async (name, args) => {
    const r = await rawHttp({
      port: mcpPort,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const parsed = JSON.parse(r.body)
    return { isError: Boolean(parsed.result.isError), data: JSON.parse(parsed.result.content[0].text) }
  }

  try {
    // Seed a prior completed turn in jobStore so buildLocalHistoryRecap has real history to inject
    const now = new Date().toISOString()
    stack.jobStore.create({
      id: 'seed-turn-1',
      status: 'done',
      createdAt: now,
      finishedAt: now,
      prompt: '定位 target.js 为什么返回旧值',
      args: { model: 'gpt-6.3-astra' },
      result: { followup: 'dot_prev_turn', summary: '根因是导出了字符串 old' },
    })

    // Run 4-subagent local parallel orchestration with expired followup + editable/readonly mix
    const sub = await callTool('dot_delegate_async', {
      prompt: '修复 target.js 并核对',
      workspace_root: ws,
      editable_paths: ['target.js'],
      readonly_paths: ['ref.js'],
      followup: 'dot_prev_turn',
      synthesize: false,
      subagents: [
        { role: 'fixer', effort: 'high', mode: 'workspace_write', prompt: 'Update target.js' },
        { role: 'rev1', effort: 'low', mode: 'readonly', prompt: 'Check types' },
        { role: 'rev2', effort: 'low', mode: 'readonly', prompt: 'Check edge cases' },
        { role: 'rev3', effort: 'low', mode: 'readonly', prompt: 'Check perf' },
      ],
    })
    assert.equal(sub.isError, false)

    const done = await callTool('dot_job', { job_id: sub.data.job_id, wait_seconds: 10 })
    assert.equal(done.data.status, 'done')

    // 1) Upstream stream semaphore capped 4 parallel subagents to <= 2 simultaneous streams (since maxConcurrency=1)
    assert.ok(peakStreams <= 2, `Expected peakStreams <= 2, got ${peakStreams}`)

    // 2) Orchestrator recovered expired followup WITH local history recap injected!
    assert.equal(done.data.matched_session_reason, 'recovered_local_recap')
    assert.ok(seenPrompts.some(p => p.includes('根因是导出了字符串 old')))
    assert.ok(seenPrompts.some(p => p.includes('[Workspace Write Scope]')))

    // 3) Stray readonly modification to ref.js was filtered out so dot-cli apply succeeds cleanly on target.js!
    assert.deepEqual(done.data.result.ignored_readonly_changes, ['ref.js'])
    await cliMain(['apply', sub.data.job_id], { skipDotEnv: true, mcpPort, dataDir })
    assert.equal(fs.readFileSync(path.join(ws, 'target.js'), 'utf8'), 'module.exports = "fixed"\n')
    assert.equal(fs.readFileSync(path.join(ws, 'ref.js'), 'utf8'), 'module.exports = "readonly"\n')

    // 4) jobs.json offloaded full change content out of main index file
    const jobsJsonRaw = fs.readFileSync(path.join(dataDir, 'jobs.json'), 'utf8')
    assert.ok(!jobsJsonRaw.includes('module.exports = "fixed"'))
    // Reloading JobStore from disk still hydrates changes seamlessly
    const reloaded = new JobStore(path.join(dataDir, 'jobs.json'))
    assert.equal(reloaded.get(sub.data.job_id).result.changes[0].content, 'module.exports = "fixed"\n')
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
