'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createUnifiedDiff, buildDiffsForChanges } = require('../src/diff')

test('createUnifiedDiff handles identical content', () => {
  const res = createUnifiedDiff('a.js', 'const x = 1\nconst y = 2\n', 'const x = 1\nconst y = 2\n')
  assert.equal(res.changed, false)
  assert.equal(res.added, 0)
  assert.equal(res.removed, 0)
  assert.equal(res.unified_diff, '')
})

test('createUnifiedDiff produces unified diff for edits', () => {
  const oldText = ['line1', 'line2', 'line3', 'line4', 'line5'].join('\n') + '\n'
  const newText = ['line1', 'line2', 'line3-edited', 'line4', 'line5', 'line6'].join('\n') + '\n'
  const res = createUnifiedDiff('demo.js', oldText, newText)
  assert.equal(res.changed, true)
  assert.equal(res.added, 2)
  assert.equal(res.removed, 1)
  assert.match(res.unified_diff, /^--- a\/demo\.js\n\+\+\+ b\/demo\.js/m)
  assert.match(res.unified_diff, /-line3\n\+line3-edited/)
  assert.match(res.unified_diff, /\+line6/)
})

test('createUnifiedDiff handles brand new empty-snapshot file', () => {
  const res = createUnifiedDiff('new.txt', '', 'hello\nworld\n')
  assert.equal(res.changed, true)
  assert.equal(res.added, 2)
  assert.equal(res.removed, 0)
  assert.match(res.unified_diff, /\+hello\n\+world/)
})

test('buildDiffsForChanges maps input snapshots to changes', () => {
  const diffs = buildDiffsForChanges(
    [{ name: 'app.js', content: 'const a = 1\n' }],
    [{ name: 'app.js', content: 'const a = 2\n' }],
  )
  assert.equal(diffs.length, 1)
  assert.equal(diffs[0].name, 'app.js')
  assert.equal(diffs[0].added, 1)
  assert.equal(diffs[0].removed, 1)
})
