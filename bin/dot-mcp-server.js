#!/usr/bin/env node
'use strict'

const { createDotStack } = require('../src/server')

async function main() {
  const stack = createDotStack()
  const { mcpPort, uiPort } = await stack.start()
  const s = stack.settingsStore.get()
  const acct = stack.accountManager ? stack.accountManager.getPublicState() : null
  const activeEmail = acct?.active_account?.email || 'none'
  const acctCount = acct?.accounts?.length || 0

  console.log(`[dot-stack] MCP server listening on http://${stack.config.mcpHost}:${mcpPort}/mcp`)
  if (uiPort) {
    console.log(`[dot-stack] Local Web Panel listening on http://${stack.config.uiHost}:${uiPort}/`)
  }
  console.log(
    `[dot-stack] Channel: Calpico Native Room (${stack.config.calpicoBaseUrl}) | ` +
    `account=${activeEmail} (${acct?.selection_mode || 'auto'}, pool=${acctCount}) | ` +
    `max_concurrency=${s.max_concurrency} | data=${stack.config.dataDir}`
  )

  let stopping = false
  const shutdown = async sig => {
    if (stopping) return
    stopping = true
    console.log(`[dot-stack] Received ${sig}, shutting down gracefully...`)
    await stack.stop(`process ${sig}`)
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch(err => {
  console.error('[dot-stack] Fatal startup error:', err.message)
  process.exit(1)
})
