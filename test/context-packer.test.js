'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { packWorkspaceContext } = require('../src/context-packer')

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stack-pack-'))
}

test('packWorkspaceContext blocks path traversal and symlink escapes', async () => {
  const ws = makeTempWorkspace()
  const outside = makeTempWorkspace()
  try {
    const secretFile = path.join(outside, 'secret.txt')
    fs.writeFileSync(secretFile, 'top secret')
    fs.symlinkSync(secretFile, path.join(ws, 'escape_link.txt'))

    await assert.rejects(
      () => packWorkspaceContext({ workspaceRoot: ws, readonlyPaths: ['../secret.txt'] }),
      /does not exist|escapes workspace_root/i,
    )
    await assert.rejects(
      () => packWorkspaceContext({ workspaceRoot: ws, readonlyPaths: ['escape_link.txt'] }),
      /escapes workspace_root/i,
    )
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('packWorkspaceContext bundles >20 readonly files, generates repo_map & git diff, and trims logs under budget', async () => {
  const ws = makeTempWorkspace()
  try {
    // Initialize temp git repo with 1 committed file + modification
    execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' })

    fs.mkdirSync(path.join(ws, 'src'))
    fs.mkdirSync(path.join(ws, 'lib'))
    fs.mkdirSync(path.join(ws, 'refs'))
    fs.writeFileSync(path.join(ws, 'src/index.js'), 'export function mainTask() { return 1 }\n')
    fs.writeFileSync(path.join(ws, 'lib/index.js'), 'export class Helper {}\n')
    execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' })
    fs.writeFileSync(path.join(ws, 'src/index.js'), 'export function mainTask() { return 2 }\n')

    // Create 24 readonly reference files (exceeds 20-file bridge limit!)
    const readonlyPaths = []
    for (let i = 1; i <= 24; i++) {
      const rel = `refs/doc_${String(i).padStart(2, '0')}.txt`
      fs.writeFileSync(path.join(ws, rel), `Reference document #${i}\n` + 'info '.repeat(30) + '\n')
      readonlyPaths.push(rel)
    }

    const packed = await packWorkspaceContext({
      workspaceRoot: ws,
      editablePaths: ['src/index.js', 'lib/index.js'],
      readonlyPaths,
      includeGitDiff: true,
      includeRepoMap: true,
      commandOutputs: [{ name: 'test.log', content: 'START\n' + 'x'.repeat(20000) + '\nFINAL_ERROR: line 42\n' }],
      maxTotalBytes: 18 * 1024, // Tight budget to force smart trimming
    })

    assert.ok(packed.files.length <= 20, `Expected <=20 slots, got ${packed.files.length}`)
    assert.ok(packed.packingReport.total_bytes <= 18 * 1024 + 512)
    assert.ok(packed.packingReport.bundled_readonly_count > 0)
    assert.equal(packed.packingReport.included_git_diff, true)
    assert.equal(packed.packingReport.included_repo_map, true)
    assert.ok(packed.packingReport.truncated.length > 0)

    // Editable files must be kept intact and mapped with disambiguated basenames
    assert.equal(packed.localFileMap['src__index.js'].editable, true)
    assert.equal(packed.localFileMap['lib__index.js'].editable, true)
    const srcSnap = packed.files.find(f => f.name === 'src__index.js')
    assert.equal(srcSnap.content, 'export function mainTask() { return 2 }\n')

    // Bundled readonly context exists
    const bundle = packed.files.find(f => f.name === 'context_bundle.txt')
    assert.ok(bundle && bundle.content.includes('=== FILE: refs/doc_24.txt ==='))

    // Repo map captured top-level symbols
    const rmap = packed.files.find(f => f.name === 'repo_map.txt')
    assert.ok(rmap && rmap.content.includes('mainTask'))
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('packWorkspaceContext probes real MP4 via local ffmpeg/ffprobe into media_metrics.txt', async t => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
  } catch {
    t.skip('ffmpeg not installed')
    return
  }

  const ws = makeTempWorkspace()
  try {
    const mp4 = path.join(ws, 'sample.mp4')
    // Synthesize a tiny 1.5s 320x180 test clip with silent audio
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=1.5:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-t', '1.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      mp4,
    ], { timeout: 15000 })

    const packed = await packWorkspaceContext({
      workspaceRoot: ws,
      mediaPaths: ['sample.mp4'],
    })

    assert.equal(packed.packingReport.media_probed.length, 1)
    assert.equal(packed.packingReport.media_probed[0].ok, true)
    const metricsFile = packed.files.find(f => f.name === 'media_metrics.txt')
    assert.ok(metricsFile)
    assert.match(metricsFile.content, /MEDIA PROBE: sample\.mp4/)
    assert.match(metricsFile.content, /320x180/)
    assert.match(metricsFile.content, /Audio Loudness:/)
    assert.match(metricsFile.content, /Black Frames/)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})
