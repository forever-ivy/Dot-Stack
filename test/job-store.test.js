'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { JobStore } = require('../src/job-store')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-store-'))
}

test('JobStore STALE_GUARD marks running jobs interrupted and saves immediately', () => {
  const dir = makeTempDir()
  const file = path.join(dir, 'jobs.json')
  fs.writeFileSync(file, JSON.stringify({
    j1: { id: 'j1', status: 'running', createdAt: new Date().toISOString(), args: { files: [{ name: 'big.js', content: 'x'.repeat(10000) }] } },
  }))

  const store = new JobStore(file)
  const j1 = store.get('j1')
  assert.equal(j1.status, 'interrupted')
  assert.equal(j1.error, 'process restarted')
  assert.equal(j1.args.files, undefined)
  assert.deepEqual(j1.args.filesMeta, [{ name: 'big.js', bytes: 10000 }])

  // Verify immediately persisted to disk without needing another write
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(onDisk.j1.status, 'interrupted')
  assert.equal(onDisk.j1.args.files, undefined)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('JobStore strips file contents and prunes by maxJobs and TTL', () => {
  const dir = makeTempDir()
  const file = path.join(dir, 'jobs.json')
  const store = new JobStore(file, { maxJobs: 3, ttlHours: 1 })

  const oldTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
  store.create({ id: 'expired', status: 'done', createdAt: oldTs, finishedAt: oldTs, args: {} })
  assert.equal(store.get('expired'), null)

  for (let i = 1; i <= 4; i++) {
    const ts = new Date(Date.now() + i * 1000).toISOString()
    store.create({
      id: `job-${i}`,
      status: 'done',
      createdAt: ts,
      finishedAt: ts,
      args: { files: [{ name: 'a.txt', content: 'secret body' }] },
    })
  }

  assert.equal(store.get('job-1'), null)
  assert.ok(store.get('job-4'))
  const disk = fs.readFileSync(file, 'utf8')
  assert.ok(!disk.includes('secret body'))
  assert.equal(fs.readdirSync(dir).filter(f => f.includes('.tmp.')).length, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})
