'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const {
  parseSubagentAck,
  isDirectSubstantiveDeliverable,
  extractChangesFromReply,
  buildDotCommandHeader,
  parseExplicitBangHeader,
} = require('../src/calpico-client')
const { inspectComputerUse } = require('../src/computer-use')

function makeTestJwt({ email, accountId, userId, plan = 'plus', expiresInSec = 7200 }) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + expiresInSec,
    sub: userId,
    'https://api.openai.com/profile': { email, name: email.split('@')[0] },
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_user_id: userId,
      chatgpt_plan_type: plan,
    },
  })).toString('base64url')
  return `${header}.${payload}.sig`
}

function httpJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : null
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: raw !== null
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
        : {},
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

function mcpCall(port, name, args = {}) {
  return httpJson(port, 'POST', '/mcp', {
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

test('Dot !<n><2-6><L|Me|H|X|M|U|P> gateway header grammar & Mode A/B ack parsing', () => {
  // Mode A: count=1 continuation vs forced new session
  assert.deepEqual(
    buildDotCommandHeader({ count: 1, effort: 'high', newSession: false, rawPrompt: '修复锁竞争' }),
    {
      explicit: false,
      header: '!h',
      body: '修复锁竞争',
      isSubagentMode: true,
      isModeB: false,
      count: 1,
      forceNew: false,
      effort: 'high',
    }
  )
  assert.equal(buildDotCommandHeader({ count: 1, effort: 'medium', newSession: true, rawPrompt: '新任务' }).header, '!nme')
  assert.equal(buildDotCommandHeader({ count: 1, effort: 'persistent', newSession: false, rawPrompt: '续聊' }).header, '!')
  assert.equal(buildDotCommandHeader({ count: 1, effort: 'persistent', newSession: true, rawPrompt: '新开' }).header, '!n')

  // Mode B: count=2..6 independent mains
  assert.equal(buildDotCommandHeader({ count: 2, effort: 'high', rawPrompt: '审查' }).header, '!2h')
  assert.equal(buildDotCommandHeader({ count: 5, effort: 'xhigh', rawPrompt: '盲审' }).header, '!5x')
  assert.equal(buildDotCommandHeader({ count: 6, effort: 'ultra', rawPrompt: '六路' }).header, '!6u')
  assert.equal(buildDotCommandHeader({ count: 3, effort: 'persistent', rawPrompt: '默认P' }).header, '!3')

  // Direct chat: count=0 sends no `!` prefix
  const direct = buildDotCommandHeader({ count: 0, effort: 'high', rawPrompt: '你好' })
  assert.equal(direct.header, '')
  assert.equal(direct.isSubagentMode, false)

  // Explicit user-typed full-width or ASCII `!` headers are preserved without double-prefixing
  const exp = parseExplicitBangHeader('！3Me 帮我三路独立检查')
  assert.ok(exp)
  assert.equal(exp.count, 3)
  assert.equal(exp.effort, 'medium')
  assert.equal(exp.isModeB, true)
  assert.equal(exp.body, '帮我三路独立检查')
  assert.equal(parseExplicitBangHeader('!important 普通感叹词不应误判'), null)

  // Mode A Ack ("主任务" + "陪跑任务") detection
  const modeAAck = parseSubagentAck([
    '会话模式：续聊原主代理',
    '已开启子代理数量：2',
    '- 子代理 1（主任务）：模型=GPT-6.3 Astra｜推理程度=High',
    '- 子代理 2（陪跑任务）：模型=GPT-6.3 Astra｜推理程度=Low（默认）',
  ].join('\n'))
  assert.ok(modeAAck)
  assert.equal(modeAAck.isModeA, true)
  assert.equal(modeAAck.sessionMode, '续聊原主代理')
  assert.equal(modeAAck.agents[0].effort, 'high')
  // Short Phase 0 pre-ack commentary vs direct `<dot_edit>` / substantive deliverable when Dot skips Phase 1 ack
  assert.equal(isDirectSubstantiveDeliverable('收到，按这次列出的八个文件名返回完整 `dot_edit`，不改目录外文件。'), false)
  assert.equal(isDirectSubstantiveDeliverable('<dot_edit name="index.html">\n<!doctype html>\n</dot_edit>'), true)
  assert.equal(isDirectSubstantiveDeliverable('---\n**先做聊天附件预览，不做完整浏览器。**'), true)
})

test('Calpico unit parsers: parseSubagentAck & extractChangesFromReply', () => {
  const ackText = [
    '会话模式：新会话',
    '已开启子代理数量：2',
    '- 子代理 1（代码边界核查）：模型=GPT-6.3 Astra｜推理程度=Persistent',
    '- 子代理 2（架构评审）：模型=GPT-6.3 Astra｜推理程度=Persistent',
  ].join('\n')
  const parsedAck = parseSubagentAck(ackText)
  assert.ok(parsedAck)
  assert.equal(parsedAck.count, 2)
  assert.equal(parsedAck.sessionMode, '新会话')
  assert.equal(parsedAck.agents.length, 2)
  assert.equal(parsedAck.agents[0].role, '代码边界核查')
  assert.equal(parsedAck.agents[0].model, 'gpt-6.3-astra')
  assert.equal(parsedAck.agents[0].effort, 'persistent')

  // Substantive Phase 2 reply must NOT be classified as ack-only
  assert.equal(parseSubagentAck('---\n### 子代理 1\n结论 A\n---\n### 子代理 2\n结论 B'), null)

  const replyWithEdit = [
    '---\n### 子代理 1\n修复了计数器边界。\n---\n### 子代理 2\n独立复核通过。',
    '<dot_edit name="counter.js">',
    '```js',
    'module.exports = { add: (a, b) => a + b }',
    '```',
    '</dot_edit>',
  ].join('\n')
  const { changes, cleanedSummary } = extractChangesFromReply(replyWithEdit, ['counter.js'])
  assert.equal(changes.length, 1)
  assert.equal(changes[0].name, 'counter.js')
  assert.equal(changes[0].content, 'module.exports = { add: (a, b) => a + b }\n')
  assert.ok(!cleanedSummary.includes('<dot_edit'))
  assert.ok(cleanedSummary.includes('已输出修改快照'))
})

test('Computer Use inspector detects native SkyComputerUseService + exec-server and account alignment', () => {
  const envB64 = 'ccarenv_b64_' + Buffer.from('ccarenv_6b1ff0ec70f8').toString('base64')
  const fakePs = [
    '100 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    `101 /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex exec-server --remote https://codex-cloud-environments.chatgpt.com/api --environment-id ${envB64}`,
    '102 /Users/test/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService',
    '103 /Users/test/.codex/plugins/cache/openai-bundled/chrome/latest/ChatGPT for Chrome',
  ]
  const stubAmAligned = {
    getPublicState: () => ({ active_account_id: 'acc-1', local_codex_account_id: 'acc-1' }),
  }
  const ready = inspectComputerUse({ accountManager: stubAmAligned, processList: fakePs })
  assert.equal(ready.status, 'available')
  assert.equal(ready.mode, 'native_ready')
  assert.equal(ready.exec_server, true)
  assert.equal(ready.sky_service, true)
  assert.equal(ready.chrome_bridge, true)
  assert.equal(ready.environment_tag, 'ccarenv_6b1ff0ec70')

  const stubAmMismatch = {
    getPublicState: () => ({ active_account_id: 'acc-2', local_codex_account_id: 'acc-1' }),
  }
  const mismatch = inspectComputerUse({ accountManager: stubAmMismatch, processList: fakePs })
  assert.equal(mismatch.status, 'unavailable')
  assert.equal(mismatch.mode, 'account_mismatch')
})

test('End-to-end Calpico Native Room (Channel B) + Auto Account Switch + Two-Phase !2 Wait + dot_apply/revert + request_id idempotency', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-calpico-e2e-'))
  const dataDir = path.join(tmpDir, 'data')
  const workspaceDir = path.join(tmpDir, 'workspace')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workspaceDir, { recursive: true })

  const targetFile = path.join(workspaceDir, 'math.js')
  fs.writeFileSync(targetFile, 'module.exports = { sum: (a, b) => a - b }\n', 'utf8')

  const codexAuthPath = path.join(tmpDir, 'auth.json')
  const acc1Token = makeTestJwt({
    email: 'alpha@example.com',
    accountId: 'acc-alpha-111',
    userId: 'user-alpha',
    plan: 'plus',
  })
  const acc2Token = makeTestJwt({
    email: 'beta@example.com',
    accountId: 'acc-beta-222',
    userId: 'user-beta',
    plan: 'pro',
  })
  fs.writeFileSync(codexAuthPath, JSON.stringify({
    tokens: { access_token: acc1Token, account_id: 'acc-alpha-111' },
  }), 'utf8')

  // Mock Calpico backend-api server supporting multiple accounts, separate rooms, two-phase delayed replies & wham/usage
  const roomsByAccount = {
    'acc-alpha-111': { id: 'room_alpha_001', messages: [], sentCount: 0 },
    'acc-beta-222': { id: 'room_beta_002', messages: [], sentCount: 0 },
  }

  const mockCalpico = http.createServer((req, res) => {
    const acctHeader = req.headers['chatgpt-account-id']
    const authHeader = String(req.headers['authorization'] || '')
    const acctKey = acctHeader || (authHeader.includes(acc2Token) ? 'acc-beta-222' : 'acc-alpha-111')
    const roomState = roomsByAccount[acctKey]
    if (!roomState) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: 'unknown account' }))
    }

    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname

    if (req.method === 'GET' && p === '/me') {
      const uid = acctKey === 'acc-beta-222' ? 'user-beta' : 'user-alpha'
      const email = acctKey === 'acc-beta-222' ? 'beta@example.com' : 'alpha@example.com'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: uid, email, name: email.split('@')[0] }))
    }

    if (req.method === 'GET' && p === '/wham/usage') {
      const used5h = acctKey === 'acc-beta-222' ? 8 : 23
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        email: acctKey === 'acc-beta-222' ? 'beta@example.com' : 'alpha@example.com',
        plan_type: acctKey === 'acc-beta-222' ? 'pro' : 'plus',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: used5h, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 12000 },
          secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 400000 },
        },
      }))
    }

    if (req.method === 'GET' && p === '/messaging/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ items: [{ id: roomState.id, name: 'dot', type: 'DM' }] }))
    }

    const msgMatch = p.match(/^\/messaging\/rooms\/([^/]+)\/messages$/)
    if (msgMatch) {
      const targetRoomId = msgMatch[1]
      // Enforce strict account -> room ownership (reproduces the old room.txt 404 bug if cross-used!)
      if (targetRoomId !== roomState.id) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: 'room does not belong to this account' }))
      }

      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ items: roomState.messages.slice(-16) }))
      }

      if (req.method === 'POST') {
        let raw = ''
        req.setEncoding('utf8')
        req.on('data', c => { raw += c })
        req.on('end', () => {
          const body = JSON.parse(raw)
          roomState.sentCount++
          const uid = acctKey === 'acc-beta-222' ? 'user-beta' : 'user-alpha'
          const userMsg = {
            id: `msg_user_${roomState.sentCount}_${Date.now()}`,
            created_at: new Date().toISOString(),
            account_user_id: uid,
            content: body.content,
          }
          roomState.messages.push(userMsg)

          // Phase 0: Immediate pre-spawn commentary BEFORE Phase 1 Ack (reproduces real Stardust 23s early-exit bug!)
          setTimeout(() => {
            roomState.messages.push({
              id: `msg_pre_${roomState.sentCount}_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-member-dot',
              content: {
                text: '这轮按给定上下文评审，正在准备派发子代理。',
              },
            })
          }, 10)

          // Phase 1: Delayed Subagent Ack AFTER settleMs (110ms > settleMs 40ms) to prove Phase 0 never finishes early!
          setTimeout(() => {
            roomState.messages.push({
              id: `msg_ack_${roomState.sentCount}_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-member-dot',
              content: {
                text: [
                  '会话模式：新会话',
                  '已开启子代理数量：2',
                  '- 子代理 1（修复实现）：模型=GPT-6.3 Astra｜推理程度=Persistent',
                  '- 子代理 2（独立审查）：模型=GPT-6.3 Astra｜推理程度=Persistent',
                ].join('\n'),
              },
            })
          }, 110)

          // Phase 2 Bubble 1: Subagent 1 arrives first (200ms)
          setTimeout(() => {
            roomState.messages.push({
              id: `msg_body1_${roomState.sentCount}_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-member-dot',
              content: {
                text: [
                  '---',
                  '### 子代理 1',
                  `已在账号 ${acctKey} 下将减号修正为加号。`,
                  '<dot_edit name="math.js">',
                  'module.exports = { sum: (a, b) => a + b }',
                  '</dot_edit>',
                ].join('\n'),
              },
            })
          }, 200)

          // Phase 2 Bubble 2: Subagent 2 arrives 100ms AFTER Subagent 1 (> settleMs 40ms) to prove Mode B waits for ALL N subagents!
          setTimeout(() => {
            roomState.messages.push({
              id: `msg_body2_${roomState.sentCount}_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-member-dot',
              content: {
                text: [
                  '---',
                  '### 子代理 2',
                  '边界检查通过，无副作用。',
                ].join('\n'),
              },
            })
          }, 300)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(userMsg))
        })
        return
      }
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise(r => mockCalpico.listen(0, '127.0.0.1', r))
  const calpicoPort = mockCalpico.address().port

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: true,
    uiPort: 0,
    dataDir,
    codexAuthFile: codexAuthPath,
    calpicoBaseUrl: `http://127.0.0.1:${calpicoPort}`,
    calpicoOptions: { pollIntervalMs: 25, settleMs: 40 },
  })
  const { mcpPort, uiPort } = await stack.start()

  try {
    // 1) Verify initial auto-detected account from ~/.codex/auth.json + quota refresh on Web API
    const st1 = await httpJson(uiPort, 'GET', '/api/state')
    assert.equal(st1.status, 200)
    assert.equal(st1.json.channel, 'calpico-native')
    assert.equal(st1.json.accounts.active_account.email, 'alpha@example.com')

    const qRes = await httpJson(uiPort, 'POST', '/api/accounts/quota', { all: true })
    assert.equal(qRes.status, 200)
    assert.equal(qRes.json.state.active_account.quota.primary.used_percent, 23)

    // 2) Submit workspace_write task with request_id & wait_seconds (tests two-phase wait + diff extraction)
    const sub1 = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: '修复 math.js 中的 sum 函数并复核',
      workspace_root: workspaceDir,
      editable_paths: ['math.js'],
      count: 2,
      mode: 'workspace_write',
      request_id: 'idem-req-001',
      wait_seconds: 10,
    })
    assert.equal(sub1.isError, false)
    assert.equal(sub1.data.status, 'done')
    assert.equal(sub1.data.result.subagent_replies.length, 2)
    assert.ok(sub1.data.result.subagent_replies[0].content.includes('acc-alpha-111'))
    assert.equal(sub1.data.result.diffs.length, 1)
    assert.equal(sub1.data.result.diffs[0].name, 'math.js')

    // 3) Re-submitting same request_id must be idempotent (0 extra messages sent to room!)
    const sentBefore = roomsByAccount['acc-alpha-111'].sentCount
    const subDup = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: '修复 math.js 中的 sum 函数并复核',
      workspace_root: workspaceDir,
      editable_paths: ['math.js'],
      request_id: 'idem-req-001',
    })
    assert.equal(subDup.data.job_id, sub1.data.job_id)
    assert.equal(roomsByAccount['acc-alpha-111'].sentCount, sentBefore)

    // 4) dot_apply writes change to disk, dot_revert rolls it back cleanly
    const appRes = await mcpCall(mcpPort, 'dot_apply', { job_id: sub1.data.job_id })
    assert.equal(appRes.isError, false)
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'module.exports = { sum: (a, b) => a + b }\n')

    const revRes = await mcpCall(mcpPort, 'dot_revert', { job_id: sub1.data.job_id })
    assert.equal(revRes.isError, false)
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'module.exports = { sum: (a, b) => a - b }\n')

    // 5) Simulate user switching account in ~/.codex/auth.json -> auto-detected, archives alpha, switches to beta & resolves beta's own room!
    const nextMtime = new Date(Date.now() + 5000)
    fs.writeFileSync(codexAuthPath, JSON.stringify({
      tokens: { access_token: acc2Token, account_id: 'acc-beta-222' },
    }), 'utf8')
    fs.utimesSync(codexAuthPath, nextMtime, nextMtime)

    const st2 = await httpJson(uiPort, 'GET', '/api/accounts')
    assert.equal(st2.json.accounts.length, 2)
    assert.equal(st2.json.active_account.email, 'beta@example.com')

    const subBeta = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: '在新账号下检查 math.js',
      count: 2,
      mode: 'readonly',
      wait_seconds: 10,
    })
    assert.equal(subBeta.isError, false)
    assert.equal(subBeta.data.status, 'done')
    assert.ok(subBeta.data.result.summary.includes('acc-beta-222'))

    // 6) Pin back to archived alpha account via Web UI API (/api/accounts/select)
    const alphaEntry = st2.json.accounts.find(a => a.email === 'alpha@example.com')
    const pinRes = await httpJson(uiPort, 'POST', '/api/accounts/select', {
      mode: 'pinned',
      account_id: alphaEntry.id,
    })
    assert.equal(pinRes.status, 200)
    assert.equal(pinRes.json.state.selection_mode, 'pinned')
    assert.equal(pinRes.json.state.active_account.email, 'alpha@example.com')
  } finally {
    await stack.stop()
    await new Promise(r => mockCalpico.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
