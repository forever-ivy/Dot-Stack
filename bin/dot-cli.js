#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { loadConfig, atomicWriteJson } = require('../src/config')
const { resolveEffectiveAllowedRoots, assertWithinAnyAllowedRoot } = require('../src/allowed-roots')

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex')
}

function mcpCall({ host, port }, toolName, args = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    })
    const req = http.request({
      host,
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', c => { raw += c })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw)
          if (parsed.error) return reject(new Error(parsed.error.message || 'MCP error'))
          const text = parsed.result?.content?.[0]?.text
          const data = text ? JSON.parse(text) : parsed.result
          if (parsed.result?.isError) {
            return reject(new Error(data?.error || data?.message || text || 'Tool call failed'))
          }
          resolve(data)
        } catch (err) {
          reject(new Error(`Invalid MCP response (HTTP ${res.statusCode}): ${raw.slice(0, 200)}`))
        }
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

function packLocalFiles(filePaths, cwd = process.cwd()) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { files: [], fileMap: {} }
  }
  const resolved = []
  const seenAbs = new Set()
  for (const p of filePaths) {
    const abs = path.resolve(cwd, p)
    if (seenAbs.has(abs)) continue
    seenAbs.add(abs)
    const stat = fs.statSync(abs)
    if (!stat.isFile()) continue
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) {
      throw new Error(`Binary file is not supported: ${p}`)
    }
    const content = buf.toString('utf8')
    const rel = path.relative(cwd, abs) || path.basename(abs)
    resolved.push({ abs, rel, base: path.basename(abs), content })
  }

  if (resolved.length > 20) {
    throw new Error(`Too many files (${resolved.length}); maximum is 20`)
  }

  // Detect duplicate basenames and disambiguate cleanly without slashes (bridge requires basename-only names)
  const baseCount = new Map()
  for (const item of resolved) {
    baseCount.set(item.base, (baseCount.get(item.base) || 0) + 1)
  }

  const usedNames = new Set()
  const files = []
  const fileMap = {}
  let totalBytes = 0

  for (const item of resolved) {
    let flatName = baseCount.get(item.base) > 1
      ? item.rel.replace(/[\\/]+/g, '__').replace(/^\.+/, '')
      : item.base
    flatName = flatName.replace(/[\x00-\x1f\\/]/g, '_')
    while (usedNames.has(flatName)) {
      flatName = `_${flatName}`
    }
    usedNames.add(flatName)

    totalBytes += Buffer.byteLength(item.content)
    files.push({ name: flatName, content: item.content })
    fileMap[flatName] = {
      absPath: item.abs,
      relPath: item.rel,
      sha256: sha256(item.content),
    }
  }

  if (totalBytes > 512 * 1024) {
    throw new Error(`Total file size (${(totalBytes / 1024).toFixed(1)} KB) exceeds 512 KB limit`)
  }

  return { files, fileMap }
}

function getGitChangedFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' })
  const files = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    const status = line.slice(0, 2)
    if (status.includes('D')) continue
    let rel = line.slice(3).trim()
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim()
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1)
    const abs = path.resolve(cwd, rel)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      files.push(rel)
    }
  }
  return files
}

function loadCliMaps(mapsFile) {
  try {
    return JSON.parse(fs.readFileSync(mapsFile, 'utf8'))
  } catch {
    return {}
  }
}

function saveCliMap(mapsFile, jobId, fileMap) {
  const maps = loadCliMaps(mapsFile)
  maps[jobId] = { savedAt: new Date().toISOString(), files: fileMap }
  // Keep latest 100 entries
  const keys = Object.keys(maps)
  if (keys.length > 100) {
    keys
      .sort((a, b) => Date.parse(maps[a].savedAt || '') - Date.parse(maps[b].savedAt || ''))
      .slice(0, keys.length - 100)
      .forEach(k => delete maps[k])
  }
  atomicWriteJson(mapsFile, maps)
}

function applyJobChanges(jobData, fileMap, { dryRun = false, force = false, allowedRoots = null } = {}) {
  const changes = jobData?.result?.changes || []
  if (changes.length === 0) {
    return { applied: [], skipped: [], message: 'Job has no file changes to apply.' }
  }

  const applied = []
  const conflicts = []

  // First pass: validate all targets before writing anything
  const plan = []
  for (const ch of changes) {
    const entry = fileMap?.[ch.name]
    if (!entry || !entry.absPath) {
      throw new Error(`No local file mapping found for "${ch.name}". Was this job submitted via dot-cli?`)
    }
    if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
      assertWithinAnyAllowedRoot(entry.absPath, allowedRoots)
    }
    if (!force && fs.existsSync(entry.absPath)) {
      const current = fs.readFileSync(entry.absPath, 'utf8')
      if (sha256(current) !== entry.sha256) {
        conflicts.push(entry.relPath || entry.absPath)
      }
    }
    plan.push({ name: ch.name, absPath: entry.absPath, relPath: entry.relPath, content: ch.content })
  }

  if (conflicts.length > 0) {
    const err = new Error(`Local files changed since submit (use --force to overwrite): ${conflicts.join(', ')}`)
    err.code = 'CONFLICT'
    throw err
  }

  for (const item of plan) {
    if (!dryRun) {
      fs.mkdirSync(path.dirname(item.absPath), { recursive: true })
      const tmp = `${item.absPath}.dot.tmp.${process.pid}`
      fs.writeFileSync(tmp, item.content, 'utf8')
      fs.renameSync(tmp, item.absPath)
    }
    applied.push({ name: item.name, path: item.absPath, relPath: item.relPath, bytes: Buffer.byteLength(item.content) })
  }

  return { applied, dryRun }
}

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (key === 'files') {
        flags.files = flags.files || []
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          flags.files.push(argv[++i])
        }
      } else if (['watch', 'git-diff', 'dry-run', 'force', 'reset', 'help', 'no-structured'].includes(key)) {
        flags[key] = true
      } else if (i + 1 < argv.length) {
        flags[key] = argv[++i]
      } else {
        flags[key] = true
      }
    } else if (a.startsWith('-') && a.length === 2) {
      const shortMap = { p: 'prompt', f: 'files', c: 'count', e: 'effort', m: 'mode', w: 'watch', h: 'help' }
      const key = shortMap[a[1]] || a[1]
      if (key === 'files') {
        flags.files = flags.files || []
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          flags.files.push(argv[++i])
        }
      } else if (key === 'watch' || key === 'help') {
        flags[key] = true
      } else if (i + 1 < argv.length) {
        flags[key] = argv[++i]
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function printHelp() {
  console.log(`Dot-Stack Local Coding CLI

Usage:
  dot-cli submit -p "<prompt>" [options]
    -f, --files <p1> <p2>...     Attach local text files (max 20, <= 512 KB)
    --git-diff                   Attach modified files from git status
    -c, --count <1-4>            Number of parallel subagents
    -e, --effort <level>         low | medium | high | xhigh | max | ultra | persistent
    -m, --mode <mode>            readonly | workspace_write
    --model <id>                 Model id (default from settings)
    --followup <dot_uuid>        Continue a previous completed job session
    --no-structured              Disable structured per-subagent reply prompt hint
    -w, --watch                  Poll until finished and print results

  dot-cli watch <job_id> [--interval <sec>]
  dot-cli apply <job_id> [--dry-run] [--force]
  dot-cli revert <job_id> [--dry-run] [--force]
  dot-cli cancel <job_id>
  dot-cli jobs [--limit <n>]
  dot-cli config [--default-effort <lvl>] [--max-effort <lvl|none>] [--default-count <1-4>] [--max-concurrency <1-8>] [--reset]
`)
}

async function watchJob(endpoint, jobId, intervalSec = 3) {
  let seenProgress = 0
  const seenAgentStatus = new Map()

  while (true) {
    const job = await mcpCall(endpoint, 'dot_job', { job_id: jobId })
    if (job.status === 'unknown') {
      throw new Error(`Unknown job_id: ${jobId}`)
    }

    const prog = Array.isArray(job.progress) ? job.progress : []
    for (let i = seenProgress; i < prog.length; i++) {
      console.log(`[progress] ${prog[i].text}`)
    }
    seenProgress = prog.length

    for (const a of (job.agents || [])) {
      const prev = seenAgentStatus.get(a.id)
      if (prev !== a.status) {
        seenAgentStatus.set(a.id, a.status)
        console.log(`[agent] ${a.path || a.id} -> ${a.status} (${a.model || ''} ${a.effort || ''})`)
      }
    }

    if (job.status !== 'running') {
      console.log(`\n=== Job ${job.status.toUpperCase()} (${job.elapsed_seconds}s, effort=${job.effort}) ===`)
      if (job.error) {
        console.error(`Error: ${job.error}`)
        return job
      }
      const replies = job.result?.subagent_replies || []
      if (replies.length > 0) {
        for (const r of replies) {
          console.log(`\n--- Subagent: ${r.role}${r.path ? ` (${r.path})` : ''} ---`)
          console.log(r.content)
        }
      }
      console.log('\n--- Summary ---')
      console.log(job.result?.consolidated_summary || job.result?.summary || '')

      const diffs = job.result?.diffs || []
      if (diffs.length > 0) {
        console.log('\n--- Unified Diffs ---')
        for (const d of diffs) {
          console.log(`\n[${d.name}] (+${d.added} / -${d.removed})`)
          console.log(d.unified_diff)
        }
        console.log(`\nPreview apply: dot-cli apply ${job.job_id} --dry-run`)
      }
      if (job.followup) {
        console.log(`\nFollow-up ID: ${job.followup}`)
      }
      return job
    }

    await new Promise(r => setTimeout(r, Math.max(1, intervalSec) * 1000))
  }
}

async function main(argv = process.argv.slice(2), configOverrides = {}) {
  const { positional, flags } = parseArgs(argv)
  const cmd = positional[0]
  if (!cmd || flags.help) {
    printHelp()
    return
  }

  const config = loadConfig(configOverrides)
  const endpoint = { host: config.mcpHost, port: config.mcpPort }

  if (cmd === 'submit') {
    if (!flags.prompt) throw new Error('Missing -p / --prompt')
    let paths = [...(flags.files || [])]
    if (flags['git-diff']) {
      paths.push(...getGitChangedFiles(process.cwd()))
    }
    const { files, fileMap } = packLocalFiles(paths, process.cwd())
    const args = { prompt: flags.prompt }
    if (flags.count !== undefined) args.count = Number(flags.count)
    if (flags.effort !== undefined) args.effort = flags.effort
    if (flags.mode !== undefined) args.mode = flags.mode
    if (flags.model !== undefined) args.model = flags.model
    if (flags.followup !== undefined) args.followup = flags.followup
    if (flags['no-structured']) args.structured_subagent_replies = false
    if (files.length > 0) args.files = files

    const res = await mcpCall(endpoint, 'dot_delegate_async', args)
    if (Object.keys(fileMap).length > 0) {
      saveCliMap(config.cliMapsFile, res.job_id, fileMap)
    }
    console.log(`Submitted job_id=${res.job_id} effort=${res.effort}${res.effort_clamped ? ` (clamped from ${res.requested_effort})` : ''} count=${res.count} mode=${res.mode}`)
    if (flags.watch) {
      await watchJob(endpoint, res.job_id, Number(flags.interval) || 3)
    }
    return
  }

  if (cmd === 'watch') {
    const jobId = positional[1]
    if (!jobId) throw new Error('Usage: dot-cli watch <job_id>')
    await watchJob(endpoint, jobId, Number(flags.interval) || 3)
    return
  }

    if (cmd === 'apply') {
    const jobId = positional[1]
    if (!jobId) throw new Error('Usage: dot-cli apply <job_id> [--dry-run] [--force]')
    const maps = loadCliMaps(config.cliMapsFile)
    const fileMap = maps[jobId]?.files
    if (fileMap) {
      const job = await mcpCall(endpoint, 'dot_job', { job_id: jobId, include_full_content: true })
      if (job.status !== 'done') throw new Error(`Job ${jobId} is not done (status=${job.status})`)
      const { SettingsStore } = require('../src/settings-store')
      const settingsStore = new SettingsStore(config.settingsFile, config.defaultSettings)
      let allowedRoots = settingsStore.getAllowedRoots()
      if (!allowedRoots) {
        const workspaceRoot = job.workspace_root || job.workspaceRoot
        if (workspaceRoot) allowedRoots = resolveEffectiveAllowedRoots(workspaceRoot, settingsStore).allowedRoots
      }
      const out = applyJobChanges(job, fileMap, { dryRun: Boolean(flags['dry-run']), force: Boolean(flags.force), allowedRoots })
      if (out.applied.length === 0) {
        console.log(out.message)
        return
      }
      for (const item of out.applied) {
        console.log(`${out.dryRun ? '[dry-run] would write' : '[applied]'} ${item.relPath || item.path} (${item.bytes} bytes)`)
      }
      return
    }
    // Delegate v2 workspace_root jobs directly to server-side atomic dot_apply
    const serverOut = await mcpCall(endpoint, 'dot_apply', {
      job_id: jobId,
      dry_run: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
    })
    const applied = serverOut.applied || []
    if (applied.length === 0) {
      console.log(serverOut.message || 'Job has no file changes to apply.')
      return
    }
    for (const item of applied) {
      console.log(`${serverOut.dry_run ? '[dry-run] would write' : '[applied]'} ${item.path} (${item.bytes} bytes)`)
    }
    return
  }

  if (cmd === 'revert') {
    const jobId = positional[1]
    if (!jobId) throw new Error('Usage: dot-cli revert <job_id> [--dry-run] [--force]')
    const serverOut = await mcpCall(endpoint, 'dot_revert', {
      job_id: jobId,
      dry_run: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
    })
    const reverted = serverOut.reverted || []
    for (const item of reverted) {
      console.log(`${serverOut.dry_run ? '[dry-run] would revert' : `[reverted:${item.action}]`} ${item.path}`)
    }
    return
  }

  if (cmd === 'cancel') {
    const jobId = positional[1]
    if (!jobId) throw new Error('Usage: dot-cli cancel <job_id>')
    const res = await mcpCall(endpoint, 'dot_cancel', { job_id: jobId })
    console.log(JSON.stringify(res))
    return
  }

  if (cmd === 'jobs') {
    const limit = flags.limit ? Number(flags.limit) : 20
    const res = await mcpCall(endpoint, 'dot_jobs', { limit })
    console.log(`Running: ${res.running}/${res.max_concurrency}`)
    for (const j of (res.jobs || [])) {
      console.log(`${j.job_id}  [${j.status}]  effort=${j.effort || '-'}  agents=${j.agents_summary}  ${j.elapsed_seconds}s  ${j.task}`)
    }
    return
  }

  if (cmd === 'config') {
    const patch = {}
    if (flags.reset) patch.reset = true
    if (flags['default-effort']) patch.default_effort = flags['default-effort']
    if (flags['max-effort']) patch.max_effort = flags['max-effort'] === 'none' ? null : flags['max-effort']
    if (flags['default-count']) patch.default_count = Number(flags['default-count'])
    if (flags['default-mode']) patch.default_mode = flags['default-mode']
    if (flags['default-model']) patch.default_model = flags['default-model']
    if (flags['max-concurrency']) patch.max_concurrency = Number(flags['max-concurrency'])
    if (flags['job-timeout-ms']) patch.job_timeout_ms = Number(flags['job-timeout-ms'])
    if (flags['idle-timeout-ms']) patch.idle_timeout_ms = Number(flags['idle-timeout-ms'])
    if (flags['panel-override'] !== undefined) patch.panel_override = ['1', 'true', 'yes', 'on'].includes(String(flags['panel-override']).toLowerCase())
    const res = await mcpCall(endpoint, 'dot_config', patch)
    console.log(JSON.stringify(res.settings, null, 2))
    return
  }

  throw new Error(`Unknown command: ${cmd}. Run "dot-cli --help" for usage.`)
}

if (require.main === module) {
  main().catch(err => {
    console.error('[dot-cli] Error:', err.message)
    process.exit(1)
  })
}

module.exports = { main, packLocalFiles, applyJobChanges, parseArgs, mcpCall, saveCliMap, loadCliMaps }
