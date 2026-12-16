'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function decodeEnvironmentId(rawEnvId) {
  const s = String(rawEnvId || '').trim()
  if (!s) return null
  const prefix = 'ccarenv_b64_'
  if (s.startsWith(prefix)) {
    try {
      const b64 = s.slice(prefix.length).replace(/-/g, '+').replace(/_/g, '/')
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
      return Buffer.from(padded, 'base64').toString('utf8')
    } catch {
      return s
    }
  }
  return s
}

function listProcessCommands() {
  if (process.platform === 'win32') return []
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
    })
    return out
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function inspectComputerUse({ accountManager = null, processList = null } = {}) {
  const lines = Array.isArray(processList) ? processList : listProcessCommands()

  let chatgptAppRunning = false
  let execServerRunning = false
  let skyServiceRunning = false
  let chromeBridgeRunning = false
  let environmentId = null

  for (const line of lines) {
    if (line.includes('/ChatGPT.app/Contents/MacOS/ChatGPT')) {
      chatgptAppRunning = true
    }
    if (line.includes('exec-server') && line.includes('codex-cloud-environments.chatgpt.com')) {
      execServerRunning = true
      const m = line.match(/--environment-id\s+([^\s]+)/)
      if (m) environmentId = decodeEnvironmentId(m[1])
    }
    if (line.includes('SkyComputerUseService')) {
      skyServiceRunning = true
    }
    if (line.includes('ChatGPT for Chrome')) {
      chromeBridgeRunning = true
    }
  }

  const skyAppInstalled = fs.existsSync(
    path.join(os.homedir(), '.codex', 'computer-use', 'Codex Computer Use.app')
  )

  const pubState = accountManager ? accountManager.getPublicState() : null
  const activeId = pubState?.active_account_id || null
  const localId = pubState?.local_codex_account_id || null
  const accountAligned = Boolean(activeId && localId && activeId === localId)

  let status = 'unavailable'
  let evidence = 'not_configured'
  let mode = 'offline'
  let message = '桌面 ChatGPT.app 远程执行器未运行（打开 ChatGPT.app 即可激活原生桌面控制）'

  if (execServerRunning && skyServiceRunning) {
    if (!pubState || !localId || accountAligned) {
      status = 'available'
      evidence = 'verified'
      mode = 'native_ready'
      message = `原生 Computer Use 已就绪（SkyComputerUseService + 本机执行隧道在线${chromeBridgeRunning ? ' + Chrome 桥接在线' : ''}）`
    } else {
      status = 'unavailable'
      evidence = 'not_configured'
      mode = 'account_mismatch'
      message = 'Dot-Stack 当前固定账号与桌面 ChatGPT.app 登录号不一致（切回“自动跟随本机账号”即可使用桌面 Computer Use）'
    }
  } else if (chatgptAppRunning || execServerRunning) {
    status = 'unknown'
    evidence = 'configured'
    mode = 'partial'
    message = execServerRunning
      ? '云端执行隧道在线，SkyComputerUseService 按需待命'
      : 'ChatGPT.app 已启动，但云端远程执行隧道 (exec-server) 尚未连接'
  }

  return {
    status,
    evidence,
    mode,
    message,
    chatgpt_app: chatgptAppRunning,
    exec_server: execServerRunning,
    sky_service: skyServiceRunning,
    sky_installed: skyAppInstalled,
    chrome_bridge: chromeBridgeRunning,
    account_aligned: pubState ? accountAligned : null,
    environment_tag: environmentId ? environmentId.slice(0, 18) : null,
  }
}

module.exports = {
  decodeEnvironmentId,
  inspectComputerUse,
}
