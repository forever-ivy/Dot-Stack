'use strict'

const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const http = require('node:http')
const { EventEmitter } = require('node:events')

const caps = require('../src/capabilities')
const { createCapabilityService, probeCloud, probeLocal, probeGui, unknownSnapshot, STATUS, EVIDENCE } = caps
const { createUiServer } = require('../src/ui-server')
const { createMcpHandler } = require('../src/mcp-handler')

const available = message => () => ({ status: 'available', evidence: 'verified', message })

function snapshotOf(service) {
  return service.getSnapshot()
}

// 1
test('capabilities: cloud provider reports available', async () => {
  const svc = createCapabilityService({ cloud: available('cloud ok') })
  const snap = await snapshotOf(svc)
  assert.strictEqual(snap.cloud.status, STATUS.AVAILABLE)
  assert.strictEqual(snap.cloud.evidence, EVIDENCE.VERIFIED)
  assert.strictEqual(snap.cloud.name, 'cloud')
  assert.ok(snap.checkedAt)
})

// 2
test('capabilities: local provider reports available', async () => {
  const svc = createCapabilityService({ local: available('local ok') })
  const snap = await snapshotOf(svc)
  assert.strictEqual(snap.local.status, STATUS.AVAILABLE)
  assert.strictEqual(snap.local.evidence, EVIDENCE.VERIFIED)
})

// 3
test('capabilities: gui provider reports available', async () => {
  const svc = createCapabilityService({ gui: available('gui ok') })
  const snap = await snapshotOf(svc)
  assert.strictEqual(snap.gui.status, STATUS.AVAILABLE)
})

// 4
test('capabilities: missing provider yields unknown/not_probed', async () => {
  const svc = createCapabilityService({})
  const snap = await snapshotOf(svc)
  for (const name of ['cloud', 'local', 'gui']) {
    assert.strictEqual(snap[name].status, STATUS.UNKNOWN)
    assert.strictEqual(snap[name].evidence, EVIDENCE.NOT_PROBED)
  }
  const direct = await probeGui(undefined)
  assert.strictEqual(direct.status, STATUS.UNKNOWN)
})

// 5
test('capabilities: explicit permission denial yields unavailable', async () => {
  const svc = createCapabilityService({
    gui: () => ({ status: 'unavailable', evidence: 'permission_denied', message: 'accessibility not granted' }),
  })
  const snap = await snapshotOf(svc)
  assert.strictEqual(snap.gui.status, STATUS.UNAVAILABLE)
  assert.strictEqual(snap.gui.evidence, EVIDENCE.PERMISSION_DENIED)
})

// 6
test('capabilities: one failing probe does not affect the others', async () => {
  const svc = createCapabilityService({
    cloud: () => { throw new Error('socket closed') },
    local: available('local ok'),
    gui: () => ({ status: 'available', evidence: 'verified' }),
  })
  const snap = await snapshotOf(svc)
  assert.strictEqual(snap.cloud.status, STATUS.UNKNOWN)
  assert.strictEqual(snap.cloud.evidence, EVIDENCE.PROBE_FAILED)
  assert.strictEqual(snap.local.status, STATUS.AVAILABLE)
  assert.strictEqual(snap.gui.status, STATUS.AVAILABLE)
})

// 7
test('capabilities: a hanging probe terminates on timeout', async () => {
  const svc = createCapabilityService(
    { cloud: () => new Promise(() => {}), local: available('local ok') },
    { timeoutMs: 40 }
  )
  const started = Date.now()
  const snap = await snapshotOf(svc)
  assert.ok(Date.now() - started < 3000)
  assert.strictEqual(snap.cloud.status, STATUS.UNKNOWN)
  assert.strictEqual(snap.cloud.evidence, EVIDENCE.PROBE_FAILED)
  assert.match(snap.cloud.message, /timed out/)
  assert.strictEqual(snap.local.status, STATUS.AVAILABLE)
})

// 8
test('capabilities: cached snapshot is served without re-probing', async () => {
  let calls = 0
  const svc = createCapabilityService({ local: () => { calls += 1; return { status: 'available', evidence: 'verified' } } }, { cacheTtlMs: 5000 })
  const first = await snapshotOf(svc)
  const second = await snapshotOf(svc)
  assert.strictEqual(calls, 1)
  assert.strictEqual(first.checkedAt, second.checkedAt)
})

// 9
test('capabilities: refresh bypasses the cache', async () => {
  let calls = 0
  const svc = createCapabilityService({ local: () => { calls += 1; return { status: 'available', evidence: 'verified' } } }, { cacheTtlMs: 5000 })
  await snapshotOf(svc)
  await svc.getSnapshot({ refresh: true })
  assert.strictEqual(calls, 2)
  svc.invalidate()
  await snapshotOf(svc)
  assert.strictEqual(calls, 3)
})

// --- HTTP + MCP harness ---
function makeStubs(capabilityService) {
  const runner = new EventEmitter()
  runner.cancelAll = () => {}
  runner._emit = () => {}
  const jobStore = { list: () => [], get: () => null, countRunning: () => 0, getRunningIds: () => [] }
  const settingsStore = {
    get: () => ({ default_effort: 'high', max_effort: null, default_count: 'auto', default_model: 'gpt-5.6', panel_override: false, max_concurrency: 2 }),
    update: v => v,
    reset: () => ({}),
  }
  const config = { repoRoot: path.join(__dirname, '..') }
  return { runner, jobStore, settingsStore, config, capabilityService }
}

function listenUi(stubs) {
  const server = createUiServer({
    config: stubs.config,
    bridgeClient: null,
    jobRunner: stubs.runner,
    jobStore: stubs.jobStore,
    settingsStore: stubs.settingsStore,
    tokenStats: null,
    capabilityService: stubs.capabilityService,
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body), raw: body }) }
        catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

// 10
test('capabilities: GET /capabilities returns the snapshot', async () => {
  const svc = createCapabilityService({ cloud: available('cloud ok'), local: available('local ok') })
  const stubs = makeStubs(svc)
  const server = await listenUi(stubs)
  try {
    const { status, json } = await getJson(server.address().port, '/capabilities')
    assert.strictEqual(status, 200)
    assert.strictEqual(json.cloud.status, 'available')
    assert.strictEqual(json.local.status, 'available')
    assert.strictEqual(json.gui.status, 'unknown')
    assert.ok(json.checkedAt)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

// 11
test('capabilities: MCP dot_capabilities returns the snapshot', async () => {
  const svc = createCapabilityService({ local: available('local ok') })
  const stubs = makeStubs(svc)
  const handle = createMcpHandler({
    jobRunner: stubs.runner,
    jobStore: stubs.jobStore,
    settingsStore: stubs.settingsStore,
    presetsFile: path.join(__dirname, 'fixtures', 'missing-presets.json'),
    capabilityService: svc,
  })
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dot_capabilities', arguments: {} } })
  const payload = JSON.parse(res.result.content[0].text)
  assert.strictEqual(payload.local.status, 'available')
  assert.strictEqual(payload.cloud.status, 'unknown')
})

// 12
test('capabilities: HTTP and MCP agree and leak nothing sensitive', async () => {
  const svc = createCapabilityService({
    cloud: () => ({ status: 'available', evidence: 'verified', message: 'configured cloud channel healthy' }),
    local: () => ({ status: 'available', evidence: 'verified', message: 'local workspace and data dir accessible' }),
  })
  const stubs = makeStubs(svc)
  const server = await listenUi(stubs)
  try {
    const { json, raw } = await getJson(server.address().port, '/capabilities')
    const handle = createMcpHandler({
      jobRunner: stubs.runner,
      jobStore: stubs.jobStore,
      settingsStore: stubs.settingsStore,
      presetsFile: path.join(__dirname, 'fixtures', 'missing-presets.json'),
      capabilityService: svc,
    })
    const res = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dot_capabilities', arguments: {} } })
    const mcp = JSON.parse(res.result.content[0].text)
    for (const name of ['cloud', 'local', 'gui']) {
      assert.strictEqual(json[name].status, mcp[name].status)
      assert.strictEqual(json[name].evidence, mcp[name].evidence)
    }
    assert.strictEqual(json.checkedAt, mcp.checkedAt)
    assert.ok(!/\/Users\/|token|Bearer|refreshToken/i.test(raw))
    assert.ok(!/\/Users\//.test(res.result.content[0].text))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

// extra guard: unknownSnapshot shape stays usable when no service exists
test('capabilities: unknownSnapshot is safe for callers without a service', () => {
  const snap = unknownSnapshot()
  assert.strictEqual(snap.cloud.status, 'unknown')
  assert.strictEqual(snap.gui.evidence, 'not_probed')
})
