'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const ar = require('../src/allowed-roots')
const { SettingsStore } = require('../src/settings-store')
const { loadConfig } = require('../src/config')
const { applyJobChanges } = require('../bin/dot-cli')

const { CODES, resolveCanonicalPath, normalizeAllowedRoots, isPathWithinRoot } = ar

const TMP = fs.realpathSync(os.tmpdir())
const madeDirs = []

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(TMP, prefix))
  madeDirs.push(dir)
  return dir
}

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex')
}

test.after(() => {
  for (const dir of madeDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// 1
test('allowed-roots: null means uninitialized and stays null', () => {
  assert.strictEqual(normalizeAllowedRoots(null), null)
  assert.strictEqual(normalizeAllowedRoots(undefined), null)
})

// 2
test('allowed-roots: normalization canonicalizes and dedupes entries', () => {
  const root = makeDir('dot-roots-a-')
  const out = normalizeAllowedRoots([root, root, `${root}${path.sep}`])
  assert.deepStrictEqual(out, [root])
  assert.ok(path.isAbsolute(out[0]))
})

// 3
test('allowed-roots: non-array config is rejected', () => {
  assert.throws(() => normalizeAllowedRoots('/tmp'), /allowed_roots must be null or an array/)
})

// 4
test('allowed-roots: empty or non-string entries are rejected', () => {
  assert.throws(() => normalizeAllowedRoots(['']), /Invalid allowed_roots entry/)
  assert.throws(() => normalizeAllowedRoots([42]), /Invalid allowed_roots entry/)
})

// 5
test('allowed-roots: relative entries resolve to absolute canonical paths', () => {
  const out = normalizeAllowedRoots(['relative/root'])
  assert.strictEqual(out.length, 1)
  assert.ok(path.isAbsolute(out[0]))
  assert.ok(!out[0].includes('..'))
})

// 6
test('allowed-roots: containment is segment-aware (no /a vs /ab prefix trap)', () => {
  const root = makeDir('dot-roots-c-')
  const child = path.join(root, 'nested', 'file.txt')
  const sibling = `${root}-sibling`
  const inside = isPathWithinRoot(root, child)
  const same = isPathWithinRoot(root, root)
  const outside = isPathWithinRoot(root, sibling)
  assert.strictEqual(inside, true)
  assert.strictEqual(same, true)
  assert.strictEqual(outside, false)
  assert.strictEqual(isPathWithinRoot('', child), false)
})

// 7
test('allowed-roots: missing tails resolve against the nearest existing ancestor', () => {
  const root = makeDir('dot-roots-d-')
  const missing = path.join(root, 'not', 'created', 'yet.txt')
  const resolved = resolveCanonicalPath(missing)
  assert.strictEqual(resolved, missing)
  assert.strictEqual(isPathWithinRoot(root, missing), true)
})

// 8
test('allowed-roots: empty allowed set refuses every root', () => {
  const root = makeDir('dot-roots-e-')
  const verdict = ar.authorizeWorkspaceRoot(root, [])
  assert.strictEqual(verdict.ok, false)
  assert.strictEqual(verdict.code, CODES.ROOT_NOT_ALLOWED)
  assert.strictEqual(verdict.reason, 'no_allowed_roots')
})

// 9
test('allowed-roots: root outside the allowed set is refused', () => {
  const allowed = makeDir('dot-roots-f-')
  const other = makeDir('dot-roots-g-')
  const verdict = ar.authorizeWorkspaceRoot(other, [allowed])
  assert.strictEqual(verdict.ok, false)
  assert.strictEqual(verdict.code, CODES.ROOT_NOT_ALLOWED)
  assert.strictEqual(verdict.root, other)
})

// 10
test('allowed-roots: missing root reports ROOT_NOT_FOUND', () => {
  const allowed = makeDir('dot-roots-h-')
  const gone = path.join(allowed, 'no-such-dir')
  const verdict = ar.authorizeWorkspaceRoot(gone, [allowed])
  assert.strictEqual(verdict.ok, false)
  assert.strictEqual(verdict.code, CODES.ROOT_NOT_FOUND)
})

// 11
test('allowed-roots: file masquerading as root reports ROOT_NOT_DIRECTORY', () => {
  const allowed = makeDir('dot-roots-i-')
  const file = path.join(allowed, 'plain.txt')
  fs.writeFileSync(file, 'x', 'utf8')
  const verdict = ar.authorizeWorkspaceRoot(file, [allowed])
  assert.strictEqual(verdict.ok, false)
  assert.strictEqual(verdict.code, CODES.ROOT_NOT_DIRECTORY)
})

// 12
test('allowed-roots: authorized root passes and reports the matching root', () => {
  const allowed = makeDir('dot-roots-j-')
  const nested = makeDir(`dot-roots-k-${Date.now()}-`)
  const verdict = ar.authorizeWorkspaceRoot(nested, [allowed, nested])
  assert.strictEqual(verdict.ok, true)
  assert.strictEqual(verdict.code, null)
  assert.strictEqual(verdict.allowedRoot, nested)
  const childVerdict = ar.authorizeWorkspaceRoot(path.join(allowed, 'sub'), [allowed])
  assert.strictEqual(childVerdict.code, CODES.ROOT_NOT_FOUND)
})

// 13
test('allowed-roots: write target outside the workspace root is refused', () => {
  const allowed = makeDir('dot-roots-l-')
  const workspace = path.join(allowed, 'proj')
  fs.mkdirSync(workspace)
  const verdict = ar.authorizeWriteTarget(workspace, path.join(allowed, 'escape.txt'), [allowed])
  assert.strictEqual(verdict.ok, false)
  assert.strictEqual(verdict.code, CODES.TARGET_OUTSIDE_ALLOWED_ROOT)
  assert.strictEqual(verdict.reason, 'outside_workspace_root')
})

// 14
test('allowed-roots: write target inside the authorized root passes', () => {
  const allowed = makeDir('dot-roots-m-')
  const workspace = path.join(allowed, 'proj')
  fs.mkdirSync(workspace)
  const target = path.join(workspace, 'src', 'new-file.js')
  const verdict = ar.authorizeWriteTarget(workspace, target, [allowed])
  assert.strictEqual(verdict.ok, true)
  assert.strictEqual(verdict.target, target)
  assert.strictEqual(verdict.allowedRoot, allowed)
})

// 15
test('allowed-roots: throwing asserts carry the documented error codes', () => {
  const allowed = makeDir('dot-roots-n-')
  const workspace = path.join(allowed, 'proj')
  fs.mkdirSync(workspace)
  assert.throws(
    () => ar.assertAuthorizedTarget(workspace, path.join(allowed, 'escape.txt'), [allowed]),
    (err) => err.code === CODES.TARGET_OUTSIDE_ALLOWED_ROOT,
  )
  assert.throws(
    () => ar.assertAuthorizedWorkspaceRoot(workspace, []),
    (err) => err.code === CODES.ROOT_NOT_ALLOWED,
  )
  assert.strictEqual(ar.assertAuthorizedTarget(workspace, path.join(workspace, 'ok.js'), [allowed]), path.join(workspace, 'ok.js'))
})

// 16
test('allowed-roots: any-root check refuses targets outside every root', () => {
  const allowed = makeDir('dot-roots-o-')
  const other = makeDir('dot-roots-p-')
  const blocked = ar.authorizeAnyAllowedRoot(path.join(other, 'f.txt'), [allowed])
  assert.strictEqual(blocked.ok, false)
  assert.strictEqual(blocked.code, CODES.TARGET_OUTSIDE_ALLOWED_ROOT)
  const fine = ar.authorizeAnyAllowedRoot(path.join(allowed, 'f.txt'), [allowed])
  assert.strictEqual(fine.ok, true)
})

// 17
test('allowed-roots: first write adopts the workspace root once and persists it', () => {
  const dataDir = makeDir('dot-roots-data-')
  const first = makeDir('dot-roots-first-')
  const second = makeDir('dot-roots-second-')
  const config = loadConfig({ dataDir })
  const store = new SettingsStore(config.settingsFile, config.defaultSettings)

  assert.strictEqual(store.getAllowedRoots(), null)
  const adopted = ar.resolveEffectiveAllowedRoots(first, store)
  assert.strictEqual(adopted.bootstrapped, true)
  assert.deepStrictEqual(adopted.allowedRoots, [first])
  assert.deepStrictEqual(store.getAllowedRoots(), [first])

  const reread = new SettingsStore(config.settingsFile, config.defaultSettings)
  assert.deepStrictEqual(reread.getAllowedRoots(), [first])

  const again = ar.resolveEffectiveAllowedRoots(second, store)
  assert.strictEqual(again.bootstrapped, false)
  assert.deepStrictEqual(again.allowedRoots, [first])
  assert.throws(
    () => ar.assertAuthorizedWorkspaceRoot(second, again.allowedRoots),
    (err) => err.code === CODES.ROOT_NOT_ALLOWED,
  )
  assert.strictEqual(ar.assertAuthorizedWorkspaceRoot(first, again.allowedRoots), first)
})

// 18
test('allowed-roots: settings store validates allowed_roots shape', () => {
  const dataDir = makeDir('dot-roots-data2-')
  const config = loadConfig({ dataDir })
  const store = new SettingsStore(config.settingsFile, config.defaultSettings)
  const root = makeDir('dot-roots-q-')

  assert.deepStrictEqual(store.setAllowedRoots([root]), [root])
  assert.deepStrictEqual(store.getAllowedRoots(), [root])
  assert.strictEqual(store.setAllowedRoots(null), null)
  assert.strictEqual(store.getAllowedRoots(), null)

  assert.throws(() => store.update({ allowed_roots: ['relative/dir'] }), /absolute path/)
  assert.throws(() => store.update({ allowed_roots: 'nope' }), /allowed_roots must be null or an array/)
  assert.throws(() => store.update({ allowed_roots: new Array(33).fill(root) }), /at most 32 entries/)
})

// 19
test('allowed-roots: cli apply refuses targets outside the supplied roots', () => {
  const allowed = makeDir('dot-roots-r-')
  const outside = makeDir('dot-roots-s-')
  const workspace = path.join(allowed, 'proj')
  fs.mkdirSync(workspace)
  const content = 'hello\n'
  const target = path.join(workspace, 'a.txt')
  const jobData = { result: { changes: [{ name: 'a.txt', content }] } }
  const fileMap = { 'a.txt': { absPath: target, relPath: 'a.txt', sha256: sha256('') } }

  assert.throws(
    () => applyJobChanges(jobData, fileMap, { allowedRoots: [outside] }),
    (err) => err.code === CODES.TARGET_OUTSIDE_ALLOWED_ROOT,
  )
  assert.strictEqual(fs.existsSync(target), false)

  const ok = applyJobChanges(jobData, fileMap, { allowedRoots: [allowed] })
  assert.strictEqual(ok.applied.length, 1)
  assert.strictEqual(fs.readFileSync(target, 'utf8'), content)
})

// 20
test('allowed-roots: cli apply without allowedRoots keeps legacy behaviour', () => {
  const dir = makeDir('dot-roots-t-')
  const target = path.join(dir, 'legacy.txt')
  const content = 'legacy\n'
  const jobData = { result: { changes: [{ name: 'legacy.txt', content }] } }
  const fileMap = { 'legacy.txt': { absPath: target, relPath: 'legacy.txt', sha256: sha256('') } }
  const out = applyJobChanges(jobData, fileMap, {})
  assert.strictEqual(out.applied.length, 1)
  assert.strictEqual(fs.readFileSync(target, 'utf8'), content)
})

// 21
test('allowed-roots: dot_config schema exposes allowed_roots as an array of paths', () => {
  const { buildToolDefinitions } = require('../src/mcp-handler')
  const dataDir = makeDir('dot-roots-data3-')
  const config = loadConfig({ dataDir })
  const store = new SettingsStore(config.settingsFile, config.defaultSettings)
  const tools = buildToolDefinitions(store, config.presetsFile)
  const cfg = tools.find((t) => t.name === 'dot_config')
  assert.ok(cfg, 'dot_config must be present')
  const schema = cfg.inputSchema.properties.allowed_roots
  assert.strictEqual(schema.type, 'array')
  assert.strictEqual(schema.items.type, 'string')
})
