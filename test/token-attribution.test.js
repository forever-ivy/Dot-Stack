'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { assignEntryAttribution, buildJobIntervals, countConcurrentJobs, REASONS, DEFAULT_TOLERANCE } = require('../src/token-attribution')
const { TokenStatsEngine } = require('../src/token-stats')

const T0 = Date.parse('2026-12-16T10:00:00.000Z')

function iso(offsetMs) {
  return new Date(T0 + offsetMs).toISOString()
}

function job(id, startMs, endMs, status = 'done') {
  return {
    id,
    status,
    startedAt: iso(startMs),
    finishedAt: endMs === null ? null : iso(endMs),
  }
}

function entry(key, offsetMs, totalTokens = 1000, channel = 'delegate') {
  return { key, ts: T0 + offsetMs, totalTokens, channel }
}

const madeDirs = []
function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix))
  madeDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of madeDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// 1
test('token-attribution: single non-overlapping job claims its entry uniquely', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [entry('e1', 30000)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 120000 })
  assert.strictEqual(out.perEntry.get('e1').reason, REASONS.UNIQUE)
  assert.strictEqual(out.perEntry.get('e1').jobId, 'j1')
  assert.deepStrictEqual(out.perJob.get('j1'), ['e1'])
  assert.strictEqual(out.stats.unique, 1)
})

// 2
test('token-attribution: entry before the window is unmatched', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [entry('e1', -DEFAULT_TOLERANCE.beforeMs - 1)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 120000 })
  assert.strictEqual(out.perEntry.get('e1').reason, REASONS.NO_WINDOW)
  assert.strictEqual(out.perEntry.get('e1').jobId, null)
  assert.strictEqual(out.stats.unmatched, 1)
})

// 3
test('token-attribution: entry after the window is unmatched', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [entry('e1', 60000 + DEFAULT_TOLERANCE.afterMs + 1)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 300000 })
  assert.strictEqual(out.stats.unmatched, 1)
  assert.strictEqual(out.stats.unique, 0)
})

// 4
test('token-attribution: tolerance boundaries are inclusive', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [
    entry('early', -DEFAULT_TOLERANCE.beforeMs),
    entry('late', 60000 + DEFAULT_TOLERANCE.afterMs),
  ]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 300000 })
  assert.strictEqual(out.perEntry.get('early').jobId, 'j1')
  assert.strictEqual(out.perEntry.get('late').jobId, 'j1')
})

// 5
test('token-attribution: entry inside two overlapping jobs is ambiguous and gets no job id', () => {
  const jobs = [job('j1', 0, 60000), job('j2', 30000, 90000)]
  const entries = [entry('e1', 45000)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 200000 })
  const verdict = out.perEntry.get('e1')
  assert.strictEqual(verdict.reason, REASONS.CONCURRENT)
  assert.strictEqual(verdict.jobId, null)
  assert.deepStrictEqual(verdict.matchedJobIds.slice().sort(), ['j1', 'j2'])
  assert.ok(verdict.concurrentJobs >= 1)
  assert.strictEqual(out.stats.ambiguous, 1)
  assert.strictEqual(out.perJob.size, 0)
})

// 6
test('token-attribution: sequential jobs each claim their own entry', () => {
  const jobs = [job('j1', 0, 60000), job('j2', 100000, 160000)]
  const entries = [entry('e1', 30000), entry('e2', 130000)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 400000 })
  assert.strictEqual(out.perEntry.get('e1').jobId, 'j1')
  assert.strictEqual(out.perEntry.get('e2').jobId, 'j2')
  assert.strictEqual(out.stats.unique, 2)
})

// 7
test('token-attribution: a job overlapping a still-running job is not attributable', () => {
  const jobs = [job('done1', 0, 60000), job('run1', 30000, null, 'running')]
  const entries = [entry('e1', 20000)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 90000 })
  const verdict = out.perEntry.get('e1')
  assert.strictEqual(verdict.reason, REASONS.CONCURRENT)
  assert.strictEqual(verdict.jobId, null)
  assert.deepStrictEqual(verdict.matchedJobIds, ['done1'])
  assert.strictEqual(out.jobAttribution.get('done1').concurrent_jobs, 2)
  assert.strictEqual(out.jobAttribution.get('done1').attributable, false)
})

// 8
test('token-attribution: running jobs have an open interval and are never matched', () => {
  const jobs = [job('run1', 0, null, 'running')]
  const intervals = buildJobIntervals(jobs, T0 + 45000)
  assert.strictEqual(intervals.length, 1)
  assert.strictEqual(intervals[0].endTs, T0 + 45000)
  assert.strictEqual(intervals[0].finished, false)
  const out = assignEntryAttribution({ entries: [entry('e1', 10000)], jobs, now: T0 + 45000 })
  assert.strictEqual(out.stats.unmatched, 1)
})

// 9
test('token-attribution: concurrency counting includes failed and cancelled jobs', () => {
  const jobs = [job('j1', 0, 60000), job('bad', 10000, 20000, 'failed'), job('gone', 15000, 25000, 'cancelled')]
  const counts = countConcurrentJobs(buildJobIntervals(jobs, T0 + 100000))
  assert.strictEqual(counts.get('j1'), 3)
  assert.strictEqual(counts.get('bad'), 3)
})

// 10
test('token-attribution: result is independent of input ordering', () => {
  const jobs = [job('j1', 0, 60000), job('j2', 100000, 160000), job('j3', 30000, 40000)]
  const entries = [entry('e2', 130000), entry('e1', 30000), entry('e3', 45000), entry('e4', 500000)]
  const a = assignEntryAttribution({ entries, jobs, now: T0 + 600000 })
  const b = assignEntryAttribution({ entries: entries.slice().reverse(), jobs: jobs.slice().reverse(), now: T0 + 600000 })
  for (const key of ['e1', 'e2', 'e3', 'e4']) {
    assert.deepStrictEqual(a.perEntry.get(key).matchedJobIds.slice().sort(), b.perEntry.get(key).matchedJobIds.slice().sort())
    assert.strictEqual(a.perEntry.get(key).reason, b.perEntry.get(key).reason)
  }
  assert.deepStrictEqual(a.stats, b.stats)
})

// 11
test('token-attribution: unique + ambiguous + unmatched conserve entries and tokens', () => {
  const jobs = [job('j1', 0, 60000), job('j2', 30000, 90000), job('j3', 200000, 260000)]
  const entries = [
    entry('unique', 220000, 700),
    entry('ambiguous', 45000, 900),
    entry('unmatched', 900000, 1100),
  ]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 1000000 })
  assert.strictEqual(out.stats.unique + out.stats.ambiguous + out.stats.unmatched, out.stats.total)
  assert.strictEqual(out.stats.unique_tokens + out.stats.ambiguous_tokens + out.stats.unmatched_tokens, 2700)
  assert.strictEqual(out.stats.total, 3)
})

// 12
test('token-attribution: weights and custom tolerance widen the match window', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [entry('e1', 120000)]
  const strictMatch = assignEntryAttribution({ entries, jobs, now: T0 + 300000 })
  const wideMatch = assignEntryAttribution({ entries, jobs, now: T0 + 300000, tolerance: { beforeMs: 2000, afterMs: 120000 } })
  assert.strictEqual(strictMatch.stats.unmatched, 1)
  assert.strictEqual(wideMatch.stats.unique, 1)
})

// 13
test('token-attribution: non-delegate entries are excluded from the conservation pool', () => {
  const jobs = [job('j1', 0, 60000)]
  const entries = [entry('v1', 30000, 500, 'direct'), entry('e1', 30000, 800)]
  const out = assignEntryAttribution({ entries, jobs, now: T0 + 200000 })
  assert.strictEqual(out.perEntry.get('v1').reason, REASONS.NOT_DELEGATE)
  assert.strictEqual(out.stats.total, 1)
  assert.strictEqual(out.stats.unique, 1)
})

// 14
test('token-attribution: syncUpstream stamps metadata and never double-assigns an ambiguous entry', () => {
  const dataDir = makeDir('dot-attr-1-')
  const magpieStateFile = path.join(dataDir, 'codex-aeon-state.json')
  const ledgerFile = path.join(dataDir, 'token-ledger.json')
  const usageHistory = [
    { at: iso(45000), model: 'gpt-6.3-astra', requestedModel: 'gpt-6.3-astra', requestedEffort: 'high', reportedStatus: 'TURN_STATUS_COMPLETED', agentsSeen: 1, inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 },
  ]
  fs.writeFileSync(magpieStateFile, JSON.stringify({ usageHistory }, null, 2))

  const jobs = {
    j1: job('j1', 0, 60000),
    j2: job('j2', 30000, 90000),
  }
  const engine = new TokenStatsEngine({ ledgerFile, magpieStateFile, jobStore: { jobs } })
  engine.syncUpstream()

  const entries = [...engine.entries.values()]
  assert.strictEqual(entries.length, 1)
  const only = entries[0]
  assert.strictEqual(only.unattributable, true)
  assert.strictEqual(only.attribution_reason, REASONS.CONCURRENT)
  assert.strictEqual(only.jobId, null)
  assert.ok(only.concurrent_jobs >= 1)
  assert.strictEqual(jobs.j1.attribution.unattributable, true)
  assert.strictEqual(jobs.j1.tokenUsage.input_tokens, 0)
  assert.strictEqual(jobs.j2.tokenUsage.input_tokens, 0)
})

// 15
test('token-attribution: single-job history keeps its job id and analytics exposes unattributable KPIs', () => {
  const dataDir = makeDir('dot-attr-2-')
  const magpieStateFile = path.join(dataDir, 'codex-aeon-state.json')
  const ledgerFile = path.join(dataDir, 'token-ledger.json')
  const usageHistory = [
    { at: iso(30000), model: 'gpt-6.3-astra', requestedModel: 'gpt-6.3-astra', requestedEffort: 'high', reportedStatus: 'TURN_STATUS_COMPLETED', agentsSeen: 1, inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 200, reasoningOutputTokens: 0 },
  ]
  fs.writeFileSync(magpieStateFile, JSON.stringify({ usageHistory }, null, 2))

  const jobs = { j1: job('j1', 0, 60000) }
  const engine = new TokenStatsEngine({ ledgerFile, magpieStateFile, jobStore: { jobs } })
  engine.syncUpstream()
  const only = [...engine.entries.values()][0]
  assert.strictEqual(only.jobId, 'j1')
  assert.strictEqual(only.unattributable, false)
  assert.strictEqual(only.attribution_reason, REASONS.UNIQUE)
  assert.strictEqual(jobs.j1.tokenUsage.input_tokens, 2000)

  const analytics = engine.getAnalytics({ window: 'all' })
  assert.strictEqual(analytics.kpis.unattributable_turns, 0)
  assert.strictEqual(analytics.kpis.unattributable_tokens, 0)
  assert.strictEqual(analytics.kpis.concurrent_jobs, 0)
  assert.strictEqual(analytics.kpis.turns, 1)
})
