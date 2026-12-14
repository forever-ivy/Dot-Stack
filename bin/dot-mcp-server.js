#!/usr/bin/env node
'use strict'

const { createDotStack } = require('../src/server')

async function main() {
  const stack = createDotStack()
  const { mcpPort, uiPort } = await stack.start()
  const s = stack.settingsStore.get()

  console.log(`[dot-stack] MCP server listening on http://${stack.config.mcpHost}:${mcpPort}/mcp`)
  if (uiPort) {
    console.log(`[dot-stack] Local Web Panel listening on http://${stack.config.uiHost}:${uiPort}/`)
  }
  console.log(
    `[dot-stack] Upstream bridge: ${stack.config.bridgeHost}:${stack.config.bridgePort} | ` +
    `default_effort=${s.default_effort} | max_effort=${s.max_effort || 'unlimited'} | ` +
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
