'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { applySearchReplaceBlocks, detectElisionTruncation } = require('../src/patch-engine')
const { extractChangesFromReply } = require('../src/calpico-client')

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

test('Blindspot #2: <dot_patch> SEARCH/REPLACE engine & lazy-elision truncation sentinel guard', () => {
  const bigLines = Array.from({ length: 60 }, (_, i) => `const line_${i} = ${i};`)
  const bigOrig = bigLines.join('\n') + '\n'

  // 1) Targeted SEARCH/REPLACE patch modifies lines 10 & 45 without re-emitting 60 lines
  const patchText = [
    '<dot_patch name="big.js">',
    '<<<<<<< SEARCH',
    'const line_10 = 10;',
    'const line_11 = 11;',
    '=======',
    'const line_10 = 1000;',
    'const line_11 = 1100;',
    '>>>>>>> REPLACE',
    '<<<<<<< SEARCH',
    'const line_45 = 45;',
    '=======',
    'const line_45 = 4500;',
    '>>>>>>> REPLACE',
    '</dot_patch>',
  ].join('\n')

  const extracted = extractChangesFromReply(patchText, ['big.js'], {
    inputFiles: [{ name: 'big.js', content: bigOrig }],
  })
  assert.equal(extracted.changes.length, 1)
  assert.ok(extracted.changes[0].content.includes('const line_10 = 1000;'))
  assert.ok(extracted.changes[0].content.includes('const line_45 = 4500;'))
  assert.ok(extracted.changes[0].content.includes('const line_59 = 59;'))

  // 2) Lazy elision inside <dot_edit> ("// ... rest of file unchanged ...") is intercepted and blocked!
  const lazyReply = [
    '<dot_edit name="big.js">',
    'const line_0 = 999;',
    '// ... rest of file unchanged ...',
    'const line_59 = 59;',
    '</dot_edit>',
  ].join('\n')

  const blocked = extractChangesFromReply(lazyReply, ['big.js'], {
    inputFiles: [{ name: 'big.js', content: bigOrig }],
  })
  assert.equal(blocked.changes.length, 0, 'Truncated elision edit must NOT enter changes[]')
  assert.equal(blocked.warnings.length, 1)
  assert.ok(blocked.cleanedSummary.includes('已拦截残缺省略覆盖'))
  assert.ok(detectElisionTruncation(bigOrig, 'const a = 1;\n// 其余代码保持不变\n').truncated)
  assert.equal(typeof applySearchReplaceBlocks, 'function')
})

test('Blindspots #1, #3, #4, #5, #6: image_paths upload, editable_dirs dynamic new files, symlinked skills, binary reply artifacts, 45s wait cap, 429 quota failover & concurrent room sharding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-v4-blindspots-'))
  const dataDir = path.join(tmpDir, 'data')
  const wsDir = path.join(tmpDir, 'workspace')
  const skillsDir = path.join(tmpDir, 'skills-root')
  const externalSharedLibDir = path.join(tmpDir, 'shared-lib')

  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(path.join(wsDir, 'check'), { recursive: true })
  fs.mkdirSync(path.join(skillsDir, 'visual-qc'), { recursive: true })
  fs.mkdirSync(externalSharedLibDir, { recursive: true })

  // Create a symlinked sub-folder inside the skill (Blindspot #6: symlinked skill subdirectory)
  fs.writeFileSync(path.join(skillsDir, 'visual-qc', 'SKILL.md'), '# Visual QC Skill\nUse inspectFrame() from assets/lib/qc.js.\n', 'utf8')
  fs.writeFileSync(path.join(externalSharedLibDir, 'qc.js'), 'export function inspectFrame(img) { return true }\n', 'utf8')
  fs.symlinkSync(externalSharedLibDir, path.join(skillsDir, 'visual-qc', 'linked-lib'))

  // Create a minimal valid PNG image in workspace (Blindspot #1: image_paths)
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  )
  fs.writeFileSync(path.join(wsDir, 'check', 'frame1.png'), tinyPng)

  // Configure 2 accounts: primary (`acc-1`) and standby (`acc-2`)
  const codexAuthPath = path.join(tmpDir, 'auth.json')
  const tok1 = makeTestJwt({ email: 'primary@example.com', accountId: 'acc-1', userId: 'user-1' })
  const tok2 = makeTestJwt({ email: 'standby@example.com', accountId: 'acc-2', userId: 'user-2' })
  fs.writeFileSync(codexAuthPath, JSON.stringify({ tokens: { access_token: tok1, account_id: 'acc-1' } }), 'utf8')

  let uploadedFilesCount = 0
  let acc1Force429 = false
  const rooms = {
    'acc-1': { id: 'room_1', messages: [], activeDelayMs: 30 },
    'acc-2': { id: 'room_2', messages: [], activeDelayMs: 30 },
  }

  // Mock binary artifact server (Blindspot #6: Dot returns generated PNG diagram attachment)
  const mockBlob = http.createServer((req, res) => {
    if (req.url === '/out/diagram.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(tinyPng)
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(r => mockBlob.listen(0, '127.0.0.1', r))
  const blobPort = mockBlob.address().port

  const mockCalpico = http.createServer((req, res) => {
    const acctId = req.headers['chatgpt-account-id'] || 'acc-1'
    const rState = rooms[acctId]
    const uid = acctId === 'acc-2' ? 'user-2' : 'user-1'
    const url = new URL(req.url, 'http://127.0.0.1')

    if (url.pathname === '/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: uid, email: `${acctId}@example.com` }))
    }
    if (url.pathname === '/wham/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        rate_limit: {
          allowed: !(acctId === 'acc-1' && acc1Force429),
          limit_reached: acctId === 'acc-1' && acc1Force429,
          primary_window: { used_percent: acctId === 'acc-1' && acc1Force429 ? 100 : 12, reset_at: Math.floor(Date.now() / 1000) + 9000 },
          secondary_window: { used_percent: 25, reset_at: Math.floor(Date.now() / 1000) + 300000 },
        },
      }))
    }
    if (url.pathname === '/messaging/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ items: [{ id: rState.id, name: 'dot', type: 'DM' }] }))
    }
    if (url.pathname === `/messaging/rooms/${rState.id}/files` && req.method === 'POST') {
      req.on('data', () => {})
      req.on('end', () => {
        uploadedFilesCount++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ file_id: `CalpicoFile_img_${uploadedFilesCount}` }))
      })
      return
    }
    if (url.pathname === `/messaging/rooms/${rState.id}/messages`) {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ items: rState.messages.slice(-16) }))
      }
      if (req.method === 'POST') {
        let raw = ''
        req.setEncoding('utf8')
        req.on('data', c => { raw += c })
        req.on('end', () => {
          if (acctId === 'acc-1' && acc1Force429) {
            res.writeHead(429, { 'Content-Type': 'application/json' })
            return res.end(JSON.stringify({ error: '5h usage limit reached (429)' }))
          }
          const body = JSON.parse(raw)
          const uMsg = {
            id: `u_${acctId}_${Date.now()}_${Math.random()}`,
            request_id: body.request_id,
            created_at: new Date().toISOString(),
            account_user_id: uid,
            content: body.content,
          }
          rState.messages.push(uMsg)

          setTimeout(() => {
            rState.messages.push({
              id: `ack_${acctId}_${Date.now()}_${Math.random()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-dot',
              content: {
                text: '会话模式：新会话\n已开启子代理数量：2\n- 子代理 1（主任务）：模型=GPT-6.3 Astra｜推理程度=High\n- 子代理 2（陪跑任务）：模型=GPT-6.3 Astra｜推理程度=Low',
              },
            })
          }, 10)

          setTimeout(() => {
            // Blindspot #3: Dot invents TWO brand-new files inside authorized `editable_dirs: ["proto/new-panel"]`
            // AND attaches a binary PNG diagram!
            rState.messages.push({
              id: `fin_${acctId}_${Date.now()}_${Math.random()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-dot',
              content: {
                text: [
                  '---',
                  `Executed on account ${acctId}.`,
                  '<dot_edit name="proto/new-panel/grant-store.mjs">',
                  'export const grants = new Map()',
                  '</dot_edit>',
                  '<dot_edit name="proto/new-panel/REPORT.md">',
                  '# Visual QC Passed',
                  '</dot_edit>',
                ].join('\n'),
                attachments: [
                  {
                    type: 'file',
                    file_id: 'CalpicoFile_out_png',
                    file: {
                      name: 'diagram.png',
                      mime_type: 'image/png',
                      download_url: `http://127.0.0.1:${blobPort}/out/diagram.png`,
                    },
                  },
                ],
              },
            })
          }, rState.activeDelayMs)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(uMsg))
        })
        return
      }
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(r => mockCalpico.listen(0, '127.0.0.1', r))

  const stack = createDotStack({
    skipDotEnv: true,
    mcpPort: 0,
    uiEnabled: true,
    uiPort: 0,
    dataDir,
    skillSearchDirs: [skillsDir],
    codexAuthFile: codexAuthPath,
    calpicoBaseUrl: `http://127.0.0.1:${mockCalpico.address().port}`,
    calpicoOptions: { pollIntervalMs: 20, settleMs: 35 },
  })
  const { mcpPort, uiPort } = await stack.start()

  try {
    // Import standby account `acc-2` and mark it `gateway_ready: true` via PATCH /api/accounts/:id
    const imp = await httpJson(uiPort, 'POST', '/api/accounts/import', {
      input: JSON.stringify({ tokens: { access_token: tok2, account_id: 'acc-2' } }),
      label: 'Standby 2',
      pin: false,
    })
    assert.equal(imp.status, 200)
    const patchGw = await httpJson(uiPort, 'PATCH', `/api/accounts/${encodeURIComponent(imp.json.added_id)}`, {
      gateway_ready: true,
    })
    assert.equal(patchGw.status, 200)
    assert.equal(patchGw.json.state.accounts.find(a => a.account_id === 'acc-2').gateway_ready, true)

    // Verify tools/list wait_seconds schema caps (Blindspot #4: 45s / 55s RPC safety ceilings)
    const listRpc = await httpJson(mcpPort, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const delTool = listRpc.json.result.tools.find(t => t.name === 'dot_delegate_async')
    const jobTool = listRpc.json.result.tools.find(t => t.name === 'dot_job')
    assert.equal(delTool.inputSchema.properties.wait_seconds.maximum, 45)
    assert.equal(jobTool.inputSchema.properties.wait_seconds.maximum, 55)

    // Test 1: image_paths + symlinked skill + editable_dirs dynamic new files + binary reply artifact download!
    const res1 = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: '审查截图并实现新面板模块',
      workspace_root: wsDir,
      skills: ['visual-qc'],
      image_paths: ['check/frame1.png'],
      editable_dirs: ['proto/new-panel'],
      count: 1,
      mode: 'workspace_write',
      wait_seconds: 10,
    })
    assert.equal(res1.isError, false)
    assert.equal(res1.data.status, 'done')
    assert.equal(res1.data.packing_report.images_attached.length, 1)
    assert.equal(res1.data.packing_report.images_attached[0].name, 'frame1.png')
    assert.ok(uploadedFilesCount >= 1, 'Local image should be uploaded via /files')
    // Symlinked `linked-lib/qc.js` inside `visual-qc` skill must have been traversed!
    assert.ok(res1.data.packing_report.skills_loaded[0].included_files.includes('linked-lib/qc.js'))
    // Binary reply attachment `diagram.png` must be saved to artifacts/
    assert.equal(res1.data.result.artifacts.length, 1)
    assert.ok(fs.existsSync(res1.data.result.artifacts[0].path))
    // Both dynamically invented files inside `proto/new-panel/` must be in diffs and written by dot_apply & rolled back by dot_revert!
    assert.equal(res1.data.result.diffs.length, 2)
    const app1 = await mcpCall(mcpPort, 'dot_apply', { job_id: res1.data.job_id })
    assert.equal(app1.isError, false)
    assert.ok(fs.existsSync(path.join(wsDir, 'proto', 'new-panel', 'grant-store.mjs')))
    assert.ok(fs.existsSync(path.join(wsDir, 'proto', 'new-panel', 'REPORT.md')))

    const rev1 = await mcpCall(mcpPort, 'dot_revert', { job_id: res1.data.job_id })
    assert.equal(rev1.isError, false)
    assert.equal(fs.existsSync(path.join(wsDir, 'proto', 'new-panel', 'grant-store.mjs')), false)

    // Test 2 (Blindspot #5a): Concurrent multi-window room sharding when acc-1 is busy -> Window 2 automatically runs in parallel on acc-2!
    rooms['acc-1'].activeDelayMs = 240
    rooms['acc-2'].activeDelayMs = 40
    const [winA, winB] = await Promise.all([
      mcpCall(mcpPort, 'dot_delegate_async', {
        prompt: 'Window A long task',
        count: 1,
        new_session: true,
        wait_seconds: 10,
      }),
      new Promise(r => setTimeout(r, 25)).then(() =>
        mcpCall(mcpPort, 'dot_delegate_async', {
          prompt: 'Window B concurrent new project task',
          count: 1,
          new_session: true,
          wait_seconds: 10,
        })
      ),
    ])
    assert.ok(winA.data.result.summary.includes('Executed on account acc-1'))
    assert.ok(winB.data.result.summary.includes('Executed on account acc-2'), 'Second concurrent window must shard to idle gateway_ready standby acc-2!')

    // Test 3 (Blindspot #5b): Live 429 Quota Exhaustion on acc-1 -> automatically fails over to standby acc-2 without failing the job!
    rooms['acc-1'].activeDelayMs = 30
    acc1Force429 = true
    const failoverRes = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: 'Task hitting 429 on primary account',
      count: 1,
      new_session: true,
      wait_seconds: 10,
    })
    assert.equal(failoverRes.isError, false)
    assert.equal(failoverRes.data.status, 'done')
    assert.ok(failoverRes.data.result.summary.includes('Executed on account acc-2'))
  } finally {
    await stack.stop()
    await new Promise(r => mockCalpico.close(r))
    await new Promise(r => mockBlob.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
