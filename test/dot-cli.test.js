'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { packLocalFiles, applyJobChanges } = require('../bin/dot-cli')

test('packLocalFiles disambiguates duplicate basenames across directories', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-cli-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'))
    fs.mkdirSync(path.join(dir, 'test'))
    fs.writeFileSync(path.join(dir, 'src/index.js'), 'export const a = 1\n')
    fs.writeFileSync(path.join(dir, 'test/index.js'), 'test("a", () => {})\n')
    fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n')

    const { files, fileMap } = packLocalFiles(['src/index.js', 'test/index.js', 'README.md'], dir)
    assert.equal(files.length, 3)
    const names = files.map(f => f.name)
    assert.ok(names.includes('README.md'))
    assert.ok(names.includes('src__index.js'))
    assert.ok(names.includes('test__index.js'))
    for (const n of names) {
      assert.ok(!n.includes('/'))
      assert.ok(fileMap[n].absPath)
    }

    // Dry-run does not modify disk
    const fakeJob = {
      result: {
        changes: [{ name: 'src__index.js', content: 'export const a = 42\n' }],
      },
    }
    const dry = applyJobChanges(fakeJob, fileMap, { dryRun: true })
    assert.equal(dry.applied.length, 1)
    assert.equal(fs.readFileSync(path.join(dir, 'src/index.js'), 'utf8'), 'export const a = 1\n')

    // Real apply writes updated content
    applyJobChanges(fakeJob, fileMap, { dryRun: false })
    assert.equal(fs.readFileSync(path.join(dir, 'src/index.js'), 'utf8'), 'export const a = 42\n')

    // Subsequent apply detects sha256 conflict unless --force
    assert.throws(
      () => applyJobChanges(fakeJob, fileMap, { dryRun: false }),
      err => err.code === 'CONFLICT',
    )
    const forced = applyJobChanges(fakeJob, fileMap, { dryRun: false, force: true })
    assert.equal(forced.applied.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
