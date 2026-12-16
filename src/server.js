'use strict'

const path = require('node:path')
const fs = require('node:fs')
const http = require('node:http')
const { loadConfig } = require('./config')
const { SettingsStore } = require('./settings-store')
const { JobStore } = require('./job-store')
const { BridgeClient } = require('./bridge-client')
const { CalpicoClient } = require('./calpico-client')
const { AccountManager } = require('./account-manager')
const { inspectComputerUse } = require('./computer-use')
const { JobRunner } = require('./job-runner')
const { TokenStatsEngine } = require('./token-stats')
const { createMcpHandler } = require('./mcp-handler')
const { createUiServer, readBodyWithLimit, verifyLoopbackRequest } = require('./ui-server')
const { createCapabilityService } = require('./capabilities')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])

function createDotStack(overrides = {}) {
  const config = loadConfig(overrides)
  const allowNonLoopback = process.env.DOT_ALLOW_NON_LOOPBACK === 'true'
  if (!LOOPBACK_HOSTS.has(config.mcpHost) && !allowNonLoopback) {
    throw new Error(`Refusing to bind MCP server to non-loopback host "${config.mcpHost}" because local workspace reading and dot_apply are enabled. Keep DOT_MCP_HOST=127.0.0.1.`)
  }
  if (!LOOPBACK_HOSTS.has(config.uiHost) && !allowNonLoopback) {
    throw new Error(`Refusing to bind UI server to non-loopback host "${config.uiHost}". Keep DOT_UI_HOST=127.0.0.1.`)
  }
  const settingsStore = new SettingsStore(config.settingsFile, config.defaultSettings)
  const jobStore = new JobStore(config.jobsFile, { maxJobs: config.maxJobs, ttlHours: config.jobTtlHours })
  const useLegacyBridge = Boolean(overrides.bridgeClient || overrides.bridgePort !== undefined || process.env.DOT_USE_LEGACY_BRIDGE === 'true')
  const accountManager = overrides.accountManager || new AccountManager({
    accountsFile: config.accountsFile,
    codexAuthFile: config.codexAuthFile,
    legacyMagpieFile: config.magpieStateFile,
    baseUrl: config.calpicoBaseUrl,
    fetchImpl: overrides.fetchImpl || globalThis.fetch,
    watchIntervalMs: overrides.accountWatchIntervalMs ?? (overrides.dataDir ? 0 : 4000),
  })
  const bridgeClient = overrides.bridgeClient || (
    useLegacyBridge
      ? new BridgeClient({ host: config.bridgeHost, port: config.bridgePort })
      : new CalpicoClient({
          accountManager,
          baseUrl: config.calpicoBaseUrl,
          fetchImpl: overrides.fetchImpl || globalThis.fetch,
          ...(overrides.calpicoOptions || {}),
        })
  )
  const computerUseInspector = overrides.computerUseInspector || (() => inspectComputerUse({
    accountManager,
    processList: overrides.processList || null,
  }))
  const tokenStats = new TokenStatsEngine({
    ledgerFile: path.join(config.dataDir, 'token-ledger.json'),
    magpieStateFile: useLegacyBridge ? config.magpieStateFile : null,
    jobStore,
  })
  const jobRunner = new JobRunner({
    bridgeClient,
    jobStore,
    settingsStore,
    presetsFile: config.presetsFile,
    dataDir: config.dataDir,
    skillSearchDirs: config.skillSearchDirs,
    tokenStats,
    nativeRouting: overrides.nativeRouting || {
      enabled: process.env.DOT_CHANNEL_PREFLIGHT !== 'false',
      probe: () => bridgeClient.checkHealth(),
    },
  })
  accountManager.on('updated', pubState => {
    jobRunner._emit('accounts_updated', pubState)
  })
  const capabilityService = overrides.capabilityService || createCapabilityService({
    cloud: async () => {
      const health = await bridgeClient.checkHealth()
      if (health.ok) {
        return { status: 'available', evidence: 'verified', message: 'calpico native room channel healthy' }
      }
      return { status: 'unavailable', evidence: 'probe_failed', message: health.error || 'cloud channel unreachable' }
    },
    local: () => {
      try {
        fs.accessSync(config.repoRoot, fs.constants.R_OK)
      } catch {
        return { status: 'unavailable', evidence: 'permission_denied', message: 'workspace root not readable' }
      }
      try {
        if (fs.existsSync(config.dataDir)) fs.accessSync(config.dataDir, fs.constants.R_OK | fs.constants.W_OK)
      } catch {
        return { status: 'unavailable', evidence: 'permission_denied', message: 'local data dir not writable' }
      }
      return { status: 'available', evidence: 'verified', message: 'local workspace and data dir accessible' }
    },
    gui: () => {
      const cu = computerUseInspector()
      return { status: cu.status, evidence: cu.evidence, message: cu.message }
    },
  })
  const handleMcp = createMcpHandler({
    jobRunner,
    jobStore,
    settingsStore,
    presetsFile: config.presetsFile,
    bridgeClient,
    magpieStateFile: config.magpieStateFile,
    capabilityService,
    accountManager,
    computerUseInspector,
  })

  // MCP HTTP Server: strictly serves /mcp for local MCP clients (blocks cross-origin browser CSRF & DNS rebinding)
  const mcpServer = http.createServer(async (req, res) => {
    const guard = verifyLoopbackRequest(req, {
      allowNonLoopback,
      requireJsonContentType: req.method === 'POST',
    })
    if (!guard.ok) {
      res.writeHead(guard.status, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: guard.error }))
    }

    const pathname = (req.url || '/').split('?')[0]
    if (pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      return res.end('{"error":"not found"}')
    }
    if (req.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
      }
      if (guard.loopbackOrigin) {
        headers['Access-Control-Allow-Origin'] = guard.loopbackOrigin
        headers['Vary'] = 'Origin'
      }
      res.writeHead(204, headers)
      return res.end()
    }
    if (req.method === 'DELETE') {
      res.writeHead(204)
      return res.end()
    }
    if (req.method === 'GET') {
      console.log(`[dot-stack] mcp ${req.method} ${pathname} -> 405`)
      res.writeHead(405, { 'Allow': 'POST, DELETE, OPTIONS' })
      return res.end()
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Allow': 'POST, DELETE, OPTIONS' })
      return res.end()
    }

    let raw
    try {
      raw = await readBodyWithLimit(req, config.maxBodyBytes)
    } catch (err) {
      if (err.code === 'PAYLOAD_TOO_LARGE') {
        if (!res.writableEnded) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
        }
        return
      }
      if (!res.writableEnded) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end('{"error":"request read error"}')
      }
      return
    }

    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      return res.end('{"error":"bad json"}')
    }

    const rpcMethod = Array.isArray(msg) ? `batch(${msg.length})` : (msg?.method || 'unknown')
    const toolName = msg?.method === 'tools/call' ? `:${msg?.params?.name || ''}` : ''

    try {
      const out = await handleMcp(msg)
      if (!out) {
        console.log(`[dot-stack] mcp POST /mcp ${rpcMethod} -> 202`)
        res.writeHead(202)
        return res.end()
      }
      console.log(`[dot-stack] mcp POST /mcp ${rpcMethod}${toolName} -> 200`)
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(out))
    } catch (err) {
      console.error(`[dot-stack] mcp POST /mcp ${rpcMethod}${toolName} -> 500: ${err.message}`)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32603, message: err.message },
      }))
    }
  })

  const uiServer = config.uiEnabled
    ? createUiServer({
        config,
        bridgeClient,
        jobRunner,
        jobStore,
        settingsStore,
        tokenStats,
        capabilityService,
        accountManager,
        computerUseInspector,
      })
    : null

  async function start() {
    await new Promise((resolve, reject) => {
      mcpServer.once('error', reject)
      mcpServer.listen(config.mcpPort, config.mcpHost, () => {
        mcpServer.off('error', reject)
        resolve()
      })
    })
    const actualMcpPort = mcpServer.address().port
    config.mcpPort = actualMcpPort

    let actualUiPort = null
    if (uiServer) {
      await new Promise((resolve, reject) => {
        uiServer.once('error', reject)
        uiServer.listen(config.uiPort, config.uiHost, () => {
          uiServer.off('error', reject)
          resolve()
        })
      })
      actualUiPort = uiServer.address().port
      config.uiPort = actualUiPort
    }

    return { mcpPort: actualMcpPort, uiPort: actualUiPort }
  }

  async function stop(reason = 'server shutting down') {
    accountManager.stop()
    jobRunner.cancelAll(reason)
    const closes = []
    if (mcpServer.listening) {
      closes.push(new Promise(resolve => mcpServer.close(() => resolve())))
    }
    if (uiServer && uiServer.listening) {
      closes.push(new Promise(resolve => uiServer.close(() => resolve())))
    }
    await Promise.all(closes)
  }

  return {
    config,
    settingsStore,
    jobStore,
    accountManager,
    bridgeClient,
    jobRunner,
    capabilityService,
    mcpServer,
    uiServer,
    start,
    stop,
  }
}

module.exports = { createDotStack }
