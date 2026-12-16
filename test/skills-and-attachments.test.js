'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDotStack } = require('../src/server')
const { loadSkillsBundle, listAvailableSkills } = require('../src/skill-loader')
const { applyPatchToSnapshots } = require('../src/calpico-client')

function makeJwt(email, accountId, userId) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 7200,
    sub: userId,
    'https://api.openai.com/profile': { email },
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_user_id: userId,
      chatgpt_plan_type: 'plus',
    },
  })).toString('base64url')
  return `${header}.${payload}.sig`
}

function mcpCall(port, name, args = {}) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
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
        const parsed = JSON.parse(data)
        resolve({
          isError: Boolean(parsed.result?.isError),
          data: JSON.parse(parsed.result.content[0].text),
        })
      })
    })
    req.on('error', reject)
    req.write(raw)
    req.end()
  })
}

test('Skill loader packs SKILL.md, exported JS/Python library signatures, and prompt-matched references', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-skill-loader-'))
  try {
    const skillDir = path.join(tmpDir, 'skills', 'mini-paper')
    fs.mkdirSync(path.join(skillDir, 'assets', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true })

    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
      '---',
      'name: mini-paper',
      'description: 3D papercraft storybook engine',
      '---',
      '# Mini Paper Skill',
      'Always use pitch ~31 deg and H.printGround() + H.fold().',
    ].join('\n'), 'utf8')

    fs.writeFileSync(path.join(skillDir, 'assets', 'lib', 'paperkit.js'), [
      'export function printGround(scene, opts) { return null }',
      'export class PaperStage {}',
      'export const DEFAULT_PITCH = 31',
    ].join('\n'), 'utf8')

    fs.writeFileSync(path.join(skillDir, 'references', 'lighting.md'), 'Use warm sun shadow + AO contact shadow.\n', 'utf8')

    const listed = listAvailableSkills({ workspaceRoot: tmpDir, includeUserGlobal: false })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, 'mini-paper')
    assert.equal(listed[0].description, '3D papercraft storybook engine')

    // Auto-detect `$mini-paper` in prompt + match `lighting` reference
    const bundle = loadSkillsBundle({
      skillSpecs: [],
      prompt: 'Build scene with $mini-paper and check lighting rules',
      workspaceRoot: tmpDir,
      includeUserGlobal: false,
    })
    assert.equal(bundle.loadedSkills.length, 1)
    assert.equal(bundle.loadedSkills[0].name, 'mini-paper')
    assert.ok(bundle.loadedSkills[0].inlined_files.includes('references/lighting.md'))
    assert.ok(bundle.files[0].content.includes('H.printGround()'))
    assert.ok(bundle.files[0].content.includes('printGround(scene, opts)'))
    assert.ok(bundle.files[0].content.includes('PaperStage'))
    assert.ok(bundle.files[0].content.includes('AO contact shadow'))
    assert.ok(bundle.promptNotice.includes('Mandatory Skill Compliance: mini-paper'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('applyPatchToSnapshots applies both Unified Diff and Codex *** Begin Patch formats', () => {
  const snapshots = [
    { name: 'stage.mjs', content: 'const scenes = []\naddChapters()\nexport default scenes\n' },
  ]

  const unified = [
    '--- a/projects/demo/stage.mjs',
    '+++ b/projects/demo/stage.mjs',
    '@@ -1,3 +1,4 @@',
    ' const scenes = []',
    ' addChapters()',
    '+scenes.sort((a, b) => a.at - b.at)',
    ' export default scenes',
  ].join('\n')
  const res1 = applyPatchToSnapshots(unified, snapshots, ['stage.mjs'])
  assert.equal(res1.length, 1)
  assert.equal(res1[0].name, 'stage.mjs')
  assert.equal(res1[0].content, 'const scenes = []\naddChapters()\nscenes.sort((a, b) => a.at - b.at)\nexport default scenes\n')

  const codexPatch = [
    '*** Begin Patch',
    '*** Update File: stage.mjs',
    '@@',
    ' addChapters()',
    '+scenes.sort((a, b) => a.at - b.at)',
    ' export default scenes',
    '*** Add File: chapters.mjs',
    '+export function addChapters() { return true }',
    '*** End Patch',
  ].join('\n')
  const res2 = applyPatchToSnapshots(codexPatch, snapshots, ['stage.mjs', 'chapters.mjs'])
  assert.equal(res2.length, 2)
  assert.equal(res2.find(x => x.name === 'chapters.mjs').content, 'export function addChapters() { return true }\n')
})

test('End-to-end: skills[] packing + Dot reply CalpicoFile attachment download (SAS URL without Bearer leak & patch attachment) -> dot_apply', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-skill-att-e2e-'))
  const dataDir = path.join(tmpDir, 'data')
  const wsDir = path.join(tmpDir, 'ws')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(path.join(wsDir, 'skills', 'paper-craft'), { recursive: true })
  fs.writeFileSync(path.join(wsDir, 'skills', 'paper-craft', 'SKILL.md'), '# Paper Craft Rule\nMUST_USE_PAPER_HARNESS_V1\n', 'utf8')
  fs.writeFileSync(path.join(wsDir, 'stage.mjs'), 'const pitch = 0\nexport default pitch\n', 'utf8')
  fs.writeFileSync(path.join(wsDir, 'chapters.mjs'), '// empty\n', 'utf8')

  const authFile = path.join(tmpDir, 'auth.json')
  const tok = makeJwt('artist@example.com', 'acc-art', 'user-art')
  fs.writeFileSync(authFile, JSON.stringify({ tokens: { access_token: tok, account_id: 'acc-art' } }), 'utf8')

  // Separate mock external Azure SAS Blob server that REJECTS requests carrying `Authorization` header!
  let sasAuthHeaderSeen = null
  const mockBlobCdn = http.createServer((req, res) => {
    sasAuthHeaderSeen = req.headers['authorization'] || null
    if (sasAuthHeaderSeen) {
      res.writeHead(403)
      return res.end('Azure SAS rejects Authorization header')
    }
    if (req.url.startsWith('/blob/chapters.mjs')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('export const chapters = ["Silly", "Happy", "Goodbye"]\n')
    }
    if (req.url.startsWith('/blob/stage.patch')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end([
        '--- a/stage.mjs',
        '+++ b/stage.mjs',
        '@@ -1,2 +1,2 @@',
        '-const pitch = 0',
        '+const pitch = 31 // paper-craft skill pitch',
        ' export default pitch',
      ].join('\n'))
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(r => mockBlobCdn.listen(0, '127.0.0.1', r))
  const cdnPort = mockBlobCdn.address().port

  let receivedUserText = ''
  const roomMessages = []
  const mockCalpico = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: 'user-art', email: 'artist@example.com' }))
    }
    if (url.pathname === '/wham/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ rate_limit: { primary_window: { used_percent: 10 }, secondary_window: { used_percent: 20 } } }))
    }
    if (url.pathname === '/messaging/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ items: [{ id: 'room_art', name: 'dot', type: 'DM' }] }))
    }
    if (url.pathname === '/messaging/rooms/room_art/files/CalpicoFile_patch_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        id: 'CalpicoFile_patch_1',
        name: 'stage.patch',
        download_url: `http://127.0.0.1:${cdnPort}/blob/stage.patch?sig=sas`,
      }))
    }
    if (url.pathname === '/messaging/rooms/room_art/messages') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ items: roomMessages }))
      }
      if (req.method === 'POST') {
        let raw = ''
        req.setEncoding('utf8')
        req.on('data', c => { raw += c })
        req.on('end', () => {
          const body = JSON.parse(raw)
          receivedUserText = body.content.text
          const uMsg = {
            id: `u_${Date.now()}`,
            request_id: body.request_id,
            created_at: new Date().toISOString(),
            account_user_id: 'user-art',
            content: body.content,
          }
          roomMessages.push(uMsg)

          setTimeout(() => {
            roomMessages.push({
              id: `ack_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-dot',
              content: {
                text: '会话模式：新会话\n已开启子代理数量：2\n- 子代理 1（主任务）：模型=GPT-6.3 Astra｜推理程度=Persistent\n- 子代理 2（陪跑任务）：模型=GPT-6.3 Astra｜推理程度=Low',
              },
            })
          }, 15)

          // Dot delivers code via room attachments instead of inline `<dot_edit>`!
          setTimeout(() => {
            roomMessages.push({
              id: `att_${Date.now()}`,
              created_at: new Date().toISOString(),
              account_user_id: 'calpico-dot',
              content: {
                text: '---\n已严格按 paper-craft Skill 完成 31° 俯视立体场景与章节文件，完整代码见附件。',
                attachments: [
                  {
                    type: 'file',
                    file_id: 'CalpicoFile_chap_1',
                    file: {
                      id: 'CalpicoFile_chap_1',
                      name: 'chapters.mjs',
                      mime_type: 'text/javascript',
                      download_url: `http://127.0.0.1:${cdnPort}/blob/chapters.mjs?sig=sas`,
                    },
                  },
                  {
                    type: 'file',
                    file_id: 'CalpicoFile_patch_1',
                    file: {
                      id: 'CalpicoFile_patch_1',
                      name: 'stage.patch',
                      mime_type: 'text/x-diff',
                      // Intentionally omit inline download_url to test `/files/{file_id}` metadata fallback!
                    },
                  },
                ],
              },
            })
          }, 45)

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
    uiEnabled: false,
    dataDir,
    codexAuthFile: authFile,
    calpicoBaseUrl: `http://127.0.0.1:${mockCalpico.address().port}`,
    calpicoOptions: { pollIntervalMs: 20, settleMs: 35 },
  })
  const { mcpPort } = await stack.start()

  try {
    const res = await mcpCall(mcpPort, 'dot_delegate_async', {
      prompt: '按技能规范完成 stage.mjs 和 chapters.mjs',
      workspace_root: wsDir,
      skills: ['paper-craft'],
      editable_paths: ['stage.mjs', 'chapters.mjs'],
      count: 1,
      mode: 'workspace_write',
      wait_seconds: 10,
    })
    assert.equal(res.isError, false)
    assert.equal(res.data.status, 'done')
    // Skill was packed & sent to Dot
    assert.ok(receivedUserText.includes('MUST_USE_PAPER_HARNESS_V1'))
    assert.equal(res.data.packing_report.loaded_skills[0].name, 'paper-craft')
    // External SAS URL had NO Authorization header leaked
    assert.equal(sasAuthHeaderSeen, null)
    // Both attachment types (direct `chapters.mjs` + `stage.patch`) converted into diffs & ready for dot_apply!
    assert.equal(res.data.result.diffs.length, 2)

    const applied = await mcpCall(mcpPort, 'dot_apply', { job_id: res.data.job_id })
    assert.equal(applied.isError, false)
    assert.equal(applied.data.applied.length, 2)
    assert.equal(
      fs.readFileSync(path.join(wsDir, 'chapters.mjs'), 'utf8'),
      'export const chapters = ["Silly", "Happy", "Goodbye"]\n'
    )
    assert.equal(
      fs.readFileSync(path.join(wsDir, 'stage.mjs'), 'utf8'),
      'const pitch = 31 // paper-craft skill pitch\nexport default pitch\n'
    )
  } finally {
    await stack.stop()
    await new Promise(r => mockCalpico.close(r))
    await new Promise(r => mockBlobCdn.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
