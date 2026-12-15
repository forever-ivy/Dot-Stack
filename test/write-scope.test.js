'use strict'

const test = require('node:test')
const assert = require('node:assert')

const ws = require('../src/write-scope')
const orchestrator = require('../src/orchestrator')

const { createWriteScope, evaluateWriteScope, buildWriteScopeNotice, filterEditableChanges, isEditableName, REASONS } = ws

// 1. editable file passes (both legacy and strict)
test('write-scope: editable file is allowed in legacy and strict mode', () => {
  const scope = createWriteScope(['a.js'], ['b.js'])
  assert.deepStrictEqual(evaluateWriteScope('a.js', scope), { allowed: true, reason: REASONS.EDITABLE })
  assert.deepStrictEqual(evaluateWriteScope('a.js', scope, { strict: true }), { allowed: true, reason: REASONS.EDITABLE })
})

// 2. readonly file is rejected even if also listed as editable
test('write-scope: readonly file is rejected', () => {
  const scope = createWriteScope(['a.js'], ['b.js'])
  assert.deepStrictEqual(evaluateWriteScope('b.js', scope), { allowed: false, reason: REASONS.READ_ONLY })
})

// 3. unknown file is rejected when editable set is non-empty
test('write-scope: unknown file is rejected when in strict mode', () => {
  const scope = createWriteScope(['a.js'], ['b.js'])
  assert.deepStrictEqual(evaluateWriteScope('c.js', scope, { strict: true }), { allowed: false, reason: REASONS.NOT_IN_SCOPE })
})

// 4. name collision: readonly wins over editable
test('write-scope: readonly wins when a name appears in both sets', () => {
  const scope = createWriteScope(['a.js'], ['a.js'])
  assert.deepStrictEqual(evaluateWriteScope('a.js', scope, { strict: true }), { allowed: false, reason: REASONS.READ_ONLY })
  const filtered = filterEditableChanges([{ name: 'a.js', content: 'x' }], ['a.js'], ['a.js'], { strict: true })
  assert.deepStrictEqual(filtered.kept, [])
  assert.deepStrictEqual(filtered.ignoredReadonly, ['a.js'])
})

// 5. empty readonly: legacy allows all, strict still bounds by editable
test('write-scope: empty readonly allows all in legacy, still bounded in strict', () => {
  const legacy = evaluateWriteScope('whatever.js', createWriteScope(['a.js'], []))
  assert.deepStrictEqual(legacy, { allowed: true, reason: REASONS.UNRESTRICTED })
  const strictUnknown = evaluateWriteScope('whatever.js', createWriteScope(['a.js'], []), { strict: true })
  assert.deepStrictEqual(strictUnknown, { allowed: false, reason: REASONS.NOT_IN_SCOPE })
  const strictEditable = evaluateWriteScope('a.js', createWriteScope(['a.js'], []), { strict: true })
  assert.deepStrictEqual(strictEditable, { allowed: true, reason: REASONS.EDITABLE })
})

// 6. both sets empty: legacy allows (current runtime), strict rejects
test('write-scope: empty editable set drops the constraint in legacy, rejects in strict', () => {
  const legacy = filterEditableChanges([{ name: 'x.js', content: '1' }], [], [])
  assert.deepStrictEqual(legacy.kept, [{ name: 'x.js', content: '1' }])
  assert.deepStrictEqual(legacy.ignoredReadonly, [])
  const strict = filterEditableChanges([{ name: 'x.js', content: '1' }], [], [], { strict: true })
  assert.deepStrictEqual(strict.kept, [])
  assert.deepStrictEqual(strict.ignoredReadonly, ['x.js'])
})

// 7. notice text and filter agree on what is editable
test('write-scope: notice declares the same editable set that the filter enforces', () => {
  const editable = ['a.js', 'c.js']
  const readonly = ['b.js']
  const notice = buildWriteScopeNotice(editable, readonly)
  assert.ok(notice.includes('Editable files (ONLY modify these): a.js, c.js'))
  assert.ok(notice.includes('Read-only reference context'))
  const filtered = filterEditableChanges(
    [{ name: 'a.js' }, { name: 'b.js' }, { name: 'c.js' }, { name: 'd.js' }],
    editable,
    readonly,
    { strict: true }
  )
  assert.deepStrictEqual(filtered.kept.map(c => c.name), ['a.js', 'c.js'])
  assert.deepStrictEqual(filtered.ignoredReadonly, ['b.js', 'd.js'])
  // Every name the notice calls editable survives the filter.
  for (const name of editable) assert.ok(filtered.kept.some(c => c.name === name))
})

// 8. orchestrator keeps byte-identical behaviour via the compat export
test('write-scope: orchestrator compat exports are the same functions', () => {
  assert.strictEqual(orchestrator.filterEditableChanges, filterEditableChanges)
  assert.strictEqual(orchestrator.buildWriteScopeNotice, buildWriteScopeNotice)
  const input = [{ name: 'a.js' }, { name: 'b.js' }, { name: 'z.js' }]
  assert.deepStrictEqual(
    orchestrator.filterEditableChanges(input, ['a.js'], ['b.js']),
    filterEditableChanges(input, ['a.js'], ['b.js'])
  )
})

// 9. job-runner resolves the shared module rather than a private copy
test('write-scope: job-runner uses the shared module', () => {
  const jr = require('../src/job-runner')
  assert.ok(jr)
  // Structural guarantee: a single definition site for both helpers.
  const fs = require('node:fs')
  const path = require('node:path')
  const srcDir = path.join(__dirname, '..', 'src')
  const hits = []
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.endsWith('.js')) continue
    const text = fs.readFileSync(path.join(srcDir, file), 'utf8')
    for (const fn of ['filterEditableChanges', 'buildWriteScopeNotice']) {
      if (new RegExp('^function ' + fn + '\\(', 'm').test(text)) hits.push(file + ':' + fn)
    }
  }
  assert.deepStrictEqual(hits.sort(), ['write-scope.js:buildWriteScopeNotice', 'write-scope.js:filterEditableChanges'])
})

// 10. rejected changes never reach the kept list
test('write-scope: rejected changes cannot enter the write plan', () => {
  const changes = [
    { name: 'ok.js', content: 'a' },
    { name: 'readonly.js', content: 'b' },
    { name: 'outside.js', content: 'c' },
  ]
  const filtered = filterEditableChanges(changes, ['ok.js'], ['readonly.js'], { strict: true })
  assert.deepStrictEqual(filtered.kept.map(c => c.name), ['ok.js'])
  assert.deepStrictEqual(filtered.ignoredReadonly.sort(), ['outside.js', 'readonly.js'])
  const keptNames = new Set(filtered.kept.map(c => c.name))
  for (const name of filtered.ignoredReadonly) assert.ok(!keptNames.has(name))
  // isEditableName is membership only and must agree with the filter.
  assert.strictEqual(isEditableName('ok.js', ['ok.js']), true)
  assert.strictEqual(isEditableName('outside.js', ['ok.js']), false)
})
