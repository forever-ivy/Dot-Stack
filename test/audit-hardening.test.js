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

test('Context Reuse: per-role native followup chains across multi-agent turns + recap for new roles & account switches', async () => {
  const calls = []
  let simulateAccountSwitch = false

  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "77777777777777777777777777777777"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        calls.push({ prompt: body.prompt, followup: body.followup || null, effort: body.effort })

        if (simulateAccountSwitch && body.followup) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          res.write(JSON.stringify({ type: 'error', message: '上次任务不可用，请新建任务' }) + '\n')
          return res.end()
        }

        let tag = 'synth'
        if (body.prompt.includes('Role: tech_fact_qc')) tag = 'tech'
        else if (body.prompt.includes('Role: editorial_experience')) tag = 'edit'
        else if (body.prompt.includes('Role: audience_retention')) tag = 'aud'

        const seq = calls.length
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'result',
          summary: `[${tag}_out_${seq}] Detailed finding for ${tag}`,
          changes: [],
          followup: `dot_${tag}_${seq}`,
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-ctx-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
    synthesisEffort: 'low',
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
    // Turn 1: 2 roles + synthesis -> produces dedicated role_followups for tech_fact_qc, editorial_experience, and __synthesis__
    const t1Sub = await callTool('dot_delegate_async', {
      prompt: '第一轮评估 EP01',
      session: 'ep01-thread',
      subagents: [
        { role: 'tech_fact_qc', effort: 'high', prompt: 'Check facts & audio' },
        { role: 'editorial_experience', effort: 'xhigh', prompt: 'Check pacing' },
      ],
    })
    const t1 = await callTool('dot_job', { job_id: t1Sub.data.job_id, wait_seconds: 5 })
    assert.equal(t1.data.status, 'done')
    const roleMap1 = t1.data.result.role_followups
    assert.ok(roleMap1.tech_fact_qc.startsWith('dot_tech_'))
    assert.ok(roleMap1.editorial_experience.startsWith('dot_edit_'))
    assert.ok(roleMap1.__synthesis__.startsWith('dot_synth_'))

    // Turn 2: Auto-matched via session='ep01-thread' (no followup passed!), adds a 3rd new role 'audience_retention'
    calls.length = 0
    const t2Sub = await callTool('dot_delegate_async', {
      prompt: '第二轮追问：高潮段改完后留存如何？',
      session: 'ep01-thread',
      subagents: [
        { role: 'tech_fact_qc', effort: 'high', prompt: 'Recheck climax timing' },
        { role: 'editorial_experience', effort: 'xhigh', prompt: 'Recheck climax pacing' },
        { role: 'audience_retention', effort: 'medium', prompt: 'Estimate retention curve' },
      ],
    })
    const t2 = await callTool('dot_job', { job_id: t2Sub.data.job_id, wait_seconds: 5 })
    assert.equal(t2.data.status, 'done')
    assert.equal(t2.data.result.reused_role_chains, 2)
    assert.equal(t2.data.result.recap_injected_branches, 1)

    const techCall2 = calls.find(c => c.prompt.includes('Role: tech_fact_qc'))
    const editCall2 = calls.find(c => c.prompt.includes('Role: editorial_experience'))
    const audCall2 = calls.find(c => c.prompt.includes('Role: audience_retention'))
    const synthCall2 = calls.find(c => c.prompt.includes('Consolidate the independent outputs'))

    // Both original roles resumed their EXACT own native thread chains!
    assert.equal(techCall2.followup, roleMap1.tech_fact_qc)
    assert.equal(editCall2.followup, roleMap1.editorial_experience)
    assert.equal(synthCall2.followup, roleMap1.__synthesis__)
    // New 3rd role got automatic multi-turn history recap so it didn't start cold!
    assert.equal(audCall2.followup, null)
    assert.match(audCall2.prompt, /\[Continued Context from Previous Dot Turn\]/)

    // Turn 3: Simulate account switch (all old dot_* chains rejected) -> falls back to role-specific local recap!
    calls.length = 0
    simulateAccountSwitch = true
    const t3Sub = await callTool('dot_delegate_async', {
      prompt: '换号后第三轮继续确认',
      session: 'ep01-thread',
      subagents: [
        { role: 'tech_fact_qc', effort: 'high', prompt: 'Final check' },
      ],
    })
    // First attempt with followup gets rejected, retry without followup succeeds once we clear flag on retry
    // Wait: keep simulateAccountSwitch=true because retry omits body.followup!
    const t3 = await callTool('dot_job', { job_id: t3Sub.data.job_id, wait_seconds: 5 })
    assert.equal(t3.data.status, 'done')
    assert.equal(t3.data.matched_session_reason, 'recovered_local_recap')
    const retriedCall = calls.find(c => c.followup === null && c.prompt.includes('Role: tech_fact_qc'))
    assert.ok(retriedCall)
    assert.match(retriedCall.prompt, /Your Prior Role Findings \(tech_fact_qc\)/)
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Anti-Downgrade: recovers from tainted followup downgraded to gpt-5.6-luna, and quarantines persistent luna downgrades', async () => {
  let mode = 'normal' // 'normal' | 'tainted_chain_only' | 'always_luna'
  const seen = []

  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "88888888888888888888888888888888"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        seen.push({ prompt: body.prompt, followup: body.followup || null })

        const shouldDowngrade =
          mode === 'always_luna' ||
          (mode === 'tainted_chain_only' && Boolean(body.followup))

        const effModel = shouldDowngrade ? 'gpt-5.6-luna' : body.model
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'result',
          summary: `Executed on ${effModel} (#${seen.length})`,
          changes: [],
          followup: `dot_chain_${seen.length}`,
          agents: [{ id: `ag_${seen.length}`, path: '/root/analyst', status: 'completed', model: effModel, effort: body.effort }],
          model: effModel,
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-luna-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    antiDowngradeRetry: true,
    dataDir,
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
    // Turn 1: Healthy turn establishes session 'luna-guard'
    const s1 = await callTool('dot_delegate_async', {
      prompt: '第一轮架构安全性分析',
      session: 'luna-guard',
      count: 1,
    })
    const d1 = await callTool('dot_job', { job_id: s1.data.job_id, wait_seconds: 5 })
    assert.equal(d1.data.status, 'done')
    assert.equal(d1.data.model, 'gpt-6.3-astra')
    assert.ok(d1.data.followup)

    // Turn 2: Old threadId is tainted and routes to gpt-5.6-luna -> auto-severs tainted chain, retries once clean, and recovers gpt-6.3-astra!
    mode = 'tainted_chain_only'
    seen.length = 0
    const s2 = await callTool('dot_delegate_async', {
      prompt: '第二轮继续深入',
      session: 'luna-guard',
      count: 1,
    })
    const d2 = await callTool('dot_job', { job_id: s2.data.job_id, wait_seconds: 5 })
    assert.equal(d2.data.status, 'done')
    assert.equal(seen.length, 2) // 1st with followup (got 5.6-luna) -> 2nd clean without followup (got 6.3-astra)
    assert.ok(seen[0].followup)
    assert.equal(seen[1].followup, null)
    assert.match(seen[1].prompt, /\[Continued Context from Previous Dot Turn\]/)
    assert.equal(d2.data.model, 'gpt-6.3-astra')
    assert.equal(d2.data.model_downgrade.recovered, true)
    assert.equal(d2.data.model_downgrade.recovered_from, 'gpt-5.6-luna')
    assert.ok(d2.data.followup)

    // Turn 3: Persistent IP/account downgrade ('always_luna') -> retries at most once, surfaces warning, and quarantines followup=null!
    mode = 'always_luna'
    seen.length = 0
    const s3 = await callTool('dot_delegate_async', {
      prompt: '第三轮触发全局节点风控',
      session: 'luna-guard',
      count: 1,
    })
    const d3 = await callTool('dot_job', { job_id: s3.data.job_id, wait_seconds: 5 })
    assert.equal(d3.data.status, 'done')
    assert.equal(seen.length, 2) // Strictly capped at 1 retry!
    assert.equal(d3.data.model, 'gpt-5.6-luna')
    assert.equal(d3.data.model_downgrade.downgraded, true)
    assert.equal(d3.data.model_downgrade.quarantined, true)
    assert.equal(d3.data.followup, null) // Poisoned threadId severed!

    // Turn 4: IP recovers ('normal') -> next turn in 'luna-guard' starts on a clean thread with local recap instead of poisoned threadId!
    mode = 'normal'
    seen.length = 0
    const s4 = await callTool('dot_delegate_async', {
      prompt: '第四轮换节点后继续',
      session: 'luna-guard',
      count: 1,
    })
    const d4 = await callTool('dot_job', { job_id: s4.data.job_id, wait_seconds: 5 })
    assert.equal(d4.data.status, 'done')
    assert.equal(d4.data.matched_session_reason, 'quarantined_clean_recap')
    assert.equal(seen[0].followup, null)
    assert.match(seen[0].prompt, /\[Continued Context from Previous Dot Turn\]/)
    assert.equal(d4.data.model, 'gpt-6.3-astra')
    assert.ok(d4.data.followup)
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Quota Optimization: auto effort scaling, single-call cloud role packing (50% fewer calls), and zero-cost default synthesis', async () => {
  const upstreamCalls = []
  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "99999999999999999999999999999999"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        upstreamCalls.push({ count: body.count, effort: body.effort, prompt: body.prompt })
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'result',
          summary: '### [Subagent: r1]\nOut 1\n\n### [Subagent: r2]\nOut 2\n\n### [Summary]\nMerged.',
          changes: [],
          followup: `dot_q_${upstreamCalls.length}`,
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-quota-'))
  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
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
    // 1) Default effort is 'auto': lightweight task passing effort='low' is NOT forced up to high/max!
    const sLow = await callTool('dot_delegate_async', {
      prompt: 'Pick 300 random integers from 1 to 355',
      effort: 'low',
      count: 1,
      new_session: true,
    })
    assert.equal(sLow.data.effort, 'low')
    await callTool('dot_job', { job_id: sLow.data.job_id, wait_seconds: 5 })

    // Short greeting without explicit effort auto-infers 'low'
    const sHi = await callTool('dot_delegate_async', { prompt: 'hi', count: 1, new_session: true })
    assert.equal(sHi.data.effort, 'low')
    await callTool('dot_job', { job_id: sHi.data.job_id, wait_seconds: 5 })

    // 2) code_review preset packs 2 specialist roles into 1 SINGLE upstream cloud delegate call (count=2)!
    upstreamCalls.length = 0
    const sRev = await callTool('dot_delegate_async', {
      prompt: '审查 auth.js 的改动',
      preset: 'code_review',
      files: [{ name: 'auth.js', content: 'module.exports = {}\n' }],
      new_session: true,
    })
    const dRev = await callTool('dot_job', { job_id: sRev.data.job_id, wait_seconds: 5 })
    assert.equal(dRev.data.status, 'done')
    assert.equal(upstreamCalls.length, 1) // 1 call instead of 3 (50% quota savings!)
    assert.equal(upstreamCalls[0].count, 2)
    assert.match(upstreamCalls[0].prompt, /fact_edge_check/)
    assert.match(upstreamCalls[0].prompt, /arch_design_review/)

    // 3) Homogeneous custom subagents (both 'high') ALSO pack into 1 SINGLE cloud call!
    upstreamCalls.length = 0
    const sHomo = await callTool('dot_delegate_async', {
      prompt: '升级节奏规划',
      new_session: true,
      subagents: [
        { role: 'rhythm_director', effort: 'high', prompt: 'Plan rhythm' },
        { role: 'audio_architect', effort: 'high', prompt: 'Plan audio' },
      ],
    })
    const dHomo = await callTool('dot_job', { job_id: sHomo.data.job_id, wait_seconds: 5 })
    assert.equal(dHomo.data.status, 'done')
    assert.equal(upstreamCalls.length, 1)
    assert.equal(upstreamCalls[0].count, 2)

    // 4) Heterogeneous custom subagents (low + high) run 2 local calls with ZERO extra synthesis call by default!
    upstreamCalls.length = 0
    const sHet = await callTool('dot_delegate_async', {
      prompt: '分档检查',
      new_session: true,
      subagents: [
        { role: 'typo_check', effort: 'low', prompt: 'Check typos' },
        { role: 'deep_arch', effort: 'high', prompt: 'Check architecture' },
      ],
    })
    const dHet = await callTool('dot_job', { job_id: sHet.data.job_id, wait_seconds: 5 })
    assert.equal(dHet.data.status, 'done')
    assert.equal(upstreamCalls.length, 2) // Only 2 calls, no 3rd cloud synthesis call!
    assert.ok(dHet.data.result.consolidated_summary.includes('typo_check'))
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Caching: multi-turn delta readonly deduplication, full-file fallback on expired thread, static-first slot order, and persistent media cache', async () => {
  const { packWorkspaceContext } = require('../src/context-packer')
  const { memoryMediaCache } = require('../src/media-probe')
  const { execFileSync } = require('node:child_process')

  let rejectFollowup = false
  const receivedCalls = []

  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"</script>')
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        if (rejectFollowup && body.followup) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          res.write(JSON.stringify({ type: 'error', message: '上次任务不可用，请新建任务' }) + '\n')
          return res.end()
        }
        receivedCalls.push({
          followup: body.followup || null,
          files: (body.files || []).map(f => ({ name: f.name, bytes: Buffer.byteLength(f.content) })),
          prompt: body.prompt,
        })
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'result',
          summary: `Turn #${receivedCalls.length} ok`,
          changes: [],
          followup: `dot_cache_${receivedCalls.length}`,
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-cache-ws-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-cache-data-'))

  // 80 KB static readonly timeline + 1 KB editable config
  fs.writeFileSync(path.join(ws, 'film.html'), '<section>' + 'timeline_frame '.repeat(5500) + '</section>\n')
  fs.writeFileSync(path.join(ws, 'config.js'), 'module.exports = { fps: 24 }\n')

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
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
    // 1) Turn 1: Static-first slot order (readonly film.html -> editable config.js -> volatile build.log)
    const s1 = await callTool('dot_delegate_async', {
      prompt: '第一轮检查时间线与配置',
      session: 'cache-thread',
      workspace_root: ws,
      editable_paths: ['config.js'],
      readonly_paths: ['film.html'],
      command_outputs: [{ name: 'build.log', content: 'warn: frame 12\n' }],
    })
    const d1 = await callTool('dot_job', { job_id: s1.data.job_id, wait_seconds: 5 })
    assert.equal(d1.data.status, 'done')
    assert.deepEqual(receivedCalls[0].files.map(f => f.name), ['film.html', 'config.js', 'build.log'])

    // 2) Turn 2 (same session, film.html unchanged on disk): 80 KB film.html is deduplicated, editable config.js still sent!
    const s2 = await callTool('dot_delegate_async', {
      prompt: '第二轮追问高潮段节奏',
      session: 'cache-thread',
      workspace_root: ws,
      editable_paths: ['config.js'],
      readonly_paths: ['film.html'],
    })
    const d2 = await callTool('dot_job', { job_id: s2.data.job_id, wait_seconds: 5 })
    assert.equal(d2.data.status, 'done')
    assert.deepEqual(receivedCalls[1].files.map(f => f.name), ['config.js'])
    assert.match(receivedCalls[1].prompt, /\[Thread Context Cache Hit\][\s\S]*film\.html/)
    assert.ok(d2.data.packing_report.delta_saved_kb >= 75)

    // 3) Turn 3 (account switch / expired followup): fallback automatically restores full 80 KB film.html!
    rejectFollowup = true
    const s3 = await callTool('dot_delegate_async', {
      prompt: '第三轮换号后继续追问',
      session: 'cache-thread',
      workspace_root: ws,
      editable_paths: ['config.js'],
      readonly_paths: ['film.html'],
    })
    const d3 = await callTool('dot_job', { job_id: s3.data.job_id, wait_seconds: 5 })
    assert.equal(d3.data.status, 'done')
    assert.deepEqual(receivedCalls[2].files.map(f => f.name), ['film.html', 'config.js'])
    assert.ok(!receivedCalls[2].prompt.includes('[Thread Context Cache Hit]'))

    // 4) Persistent disk media-cache.json avoids re-running ffmpeg when video is unchanged
    let hasFfmpeg = true
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { hasFfmpeg = false }
    if (hasFfmpeg) {
      const mp4 = path.join(ws, 'clip.mp4')
      execFileSync('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=1.0:r=12',
        '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
        '-t', '1.0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4,
      ], { timeout: 15000 })
      const cacheFile = path.join(dataDir, 'media-cache.json')
      const pFirst = await packWorkspaceContext({ workspaceRoot: ws, mediaPaths: ['clip.mp4'], mediaCacheFile: cacheFile })
      assert.equal(pFirst.packingReport.media_cache_hits, 0)

      // Clear in-memory cache to prove persistent disk media-cache.json hit (< 20ms, zero ffmpeg spawn)
      memoryMediaCache.clear()
      const t0 = Date.now()
      const pSecond = await packWorkspaceContext({ workspaceRoot: ws, mediaPaths: ['clip.mp4'], mediaCacheFile: cacheFile })
      const elapsedMs = Date.now() - t0
      assert.equal(pSecond.packingReport.media_cache_hits, 1)
      assert.ok(elapsedMs < 50, `Expected instant disk cache hit (<50ms), took ${elapsedMs}ms`)
    }
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Toolset Completeness: inline wait_seconds one-call completion, readonly_globs + editable_from_git, dot_revert rollback, and dot_config diagnostics', async () => {
  const { execFileSync } = require('node:child_process')
  const seenFiles = []
  let failWithQuotaOnce = false

  const mockBridge = http.createServer((req, res) => {
    if (req.url === '/index.html') {
      res.writeHead(200)
      return res.end('<script>const UI_TOKEN = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"</script>')
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, provider: 'codex-aeon' }))
    }
    if (req.url === '/api/ui/delegate') {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw)
        if (failWithQuotaOnce) {
          failWithQuotaOnce = false
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          res.write(JSON.stringify({ type: 'error', message: "You've hit your usage limit. Try again at 10:06 PM." }) + '\n')
          return res.end()
        }
        seenFiles.push((body.files || []).map(f => f.name))
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({
          type: 'result',
          summary: 'One-call completed with edits.',
          changes: [
            { name: 'dirty.js', content: 'module.exports = "dot_edited"\n' },
            { name: 'brand_new.js', content: 'module.exports = "created"\n' },
          ],
          followup: 'dot_complete_1',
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-comp-ws-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-comp-data-'))

  // Init git repo with an uncommitted local edit (simulating user's dirty working tree before dot_apply!)
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' })
  fs.mkdirSync(path.join(ws, 'docs/sub'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'dirty.js'), 'module.exports = "committed"\n')
  fs.writeFileSync(path.join(ws, 'docs/guide.md'), '# Guide\n')
  fs.writeFileSync(path.join(ws, 'docs/sub/spec.md'), '# Spec\n')
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' })

  // User makes an uncommitted edit on dirty.js before calling Dot
  fs.writeFileSync(path.join(ws, 'dirty.js'), 'module.exports = "user_uncommitted_draft"\n')

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: false,
    bridgePort,
    dataDir,
  })
  const { mcpPort } = await stack.start()

  const callTool = async (name, args = {}) => {
    const r = await rawHttp({
      port: mcpPort,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const parsed = JSON.parse(r.body)
    return { isError: Boolean(parsed.result.isError), data: JSON.parse(parsed.result.content[0].text) }
  }

  try {
    // 1) One-call wait_seconds + editable_from_git + readonly_globs + new file in editable_paths
    const oneCall = await callTool('dot_delegate_async', {
      prompt: '更新 dirty.js 并新建 brand_new.js',
      workspace_root: ws,
      editable_from_git: true,
      editable_paths: ['brand_new.js'],
      readonly_globs: ['docs/**/*.md'],
      mode: 'workspace_write',
      wait_seconds: 5,
    })
    assert.equal(oneCall.isError, false)
    // Returned completed job directly in 1 single tool call without needing dot_job!
    assert.equal(oneCall.data.status, 'done')
    assert.equal(oneCall.data.can_apply, true)
    assert.ok(seenFiles[0].includes('dirty.js'))
    assert.ok(seenFiles[0].includes('guide.md'))
    assert.ok(seenFiles[0].includes('spec.md'))

    // 2) dot_apply writes dirty.js & brand_new.js while backing up user's uncommitted draft
    const app = await callTool('dot_apply', { job_id: oneCall.data.job_id })
    assert.equal(app.isError, false)
    assert.equal(app.data.can_revert, true)
    assert.equal(fs.readFileSync(path.join(ws, 'dirty.js'), 'utf8'), 'module.exports = "dot_edited"\n')
    assert.equal(fs.readFileSync(path.join(ws, 'brand_new.js'), 'utf8'), 'module.exports = "created"\n')

    // Post-apply manual edit triggers conflict guard on dot_revert unless force=true
    fs.writeFileSync(path.join(ws, 'dirty.js'), 'module.exports = "manual_tweak"\n')
    const revConflict = await callTool('dot_revert', { job_id: oneCall.data.job_id })
    assert.equal(revConflict.isError, true)
    assert.match(revConflict.data.error, /modified after dot_apply/i)

    // Forced revert restores user's exact pre-apply uncommitted draft AND deletes brand_new.js!
    const revOk = await callTool('dot_revert', { job_id: oneCall.data.job_id, force: true })
    assert.equal(revOk.isError, false)
    assert.equal(fs.readFileSync(path.join(ws, 'dirty.js'), 'utf8'), 'module.exports = "user_uncommitted_draft"\n')
    assert.equal(fs.existsSync(path.join(ws, 'brand_new.js')), false)

    // 3) Trigger a quota limit error and verify dot_config surfaces live bridge health + quota_exhausted alert
    failWithQuotaOnce = true
    await callTool('dot_delegate_async', { prompt: 'trigger quota check', wait_seconds: 5, new_session: true })
    const cfg = await callTool('dot_config', {})
    assert.equal(cfg.data.diagnostics.bridge.ok, true)
    assert.ok(cfg.data.diagnostics.recent_alerts.quota_exhausted)
    assert.match(cfg.data.diagnostics.recent_alerts.quota_exhausted.error, /usage limit/i)
  } finally {
    await stack.stop()
    await new Promise(r => mockBridge.close(r))
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
