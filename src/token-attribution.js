'use strict'

// Pure attribution logic for the token ledger.
//
// One upstream usage entry can fall inside several concurrently running jobs.
// Assigning it to each of them silently double counts tokens, so the rule is:
//   - exactly one candidate job and that job ran without overlaps -> unique
//   - two or more candidate jobs, or a candidate that overlapped another job -> ambiguous
//   - no candidate job -> unmatched
// Only `unique` entries ever receive a job id.

const DEFAULT_TOLERANCE = Object.freeze({ beforeMs: 2000, afterMs: 5000 })

const REASONS = Object.freeze({
  UNIQUE: 'unique_job_window',
  CONCURRENT: 'concurrent_overlap',
  NO_WINDOW: 'no_job_window',
  NOT_DELEGATE: 'non_delegate_channel',
})

const OPEN_STATUSES = new Set(['running', 'queued', 'pending', 'preparing', 'streaming'])

function toTs(value) {
  const n = Date.parse(value || '')
  return Number.isFinite(n) ? n : 0
}

function buildJobIntervals(jobs, now = Date.now()) {
  const intervals = []
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || !job.id) continue
    const startTs = toTs(job.startedAt || job.createdAt)
    if (!startTs) continue
    const finishedTs = toTs(job.finishedAt)
    let endTs = finishedTs
    if (!endTs) {
      endTs = OPEN_STATUSES.has(job.status || '') || !job.finishedAt ? now : startTs
    }
    if (endTs < startTs) endTs = startTs
    intervals.push({
      id: job.id,
      status: job.status || null,
      startTs,
      endTs,
      finished: finishedTs > 0,
    })
  }
  return intervals
}

function intervalsOverlap(a, b) {
  return a.startTs <= b.endTs && b.startTs <= a.endTs
}

function countConcurrentJobs(intervals) {
  const counts = new Map()
  for (const a of intervals) {
    // Count includes the job itself, so >= 2 means "overlapped something".
    let n = 1
    for (const b of intervals) {
      if (b.id === a.id) continue
      if (intervalsOverlap(a, b)) n++
    }
    counts.set(a.id, n)
  }
  return counts
}

function windowContains(interval, ts, tolerance) {
  return ts >= interval.startTs - tolerance.beforeMs && ts <= interval.endTs + tolerance.afterMs
}

function assignEntryAttribution({ entries, jobs, now = Date.now(), tolerance = DEFAULT_TOLERANCE } = {}) {
  const tol = {
    beforeMs: Number.isFinite(tolerance?.beforeMs) ? tolerance.beforeMs : DEFAULT_TOLERANCE.beforeMs,
    afterMs: Number.isFinite(tolerance?.afterMs) ? tolerance.afterMs : DEFAULT_TOLERANCE.afterMs,
  }
  const intervals = buildJobIntervals(jobs, now)
  const concurrency = countConcurrentJobs(intervals)
  const matchable = intervals.filter((item) => item.finished).sort((a, b) => a.startTs - b.startTs)

  const perEntry = new Map()
  const perJob = new Map()
  const stats = { total: 0, unique: 0, ambiguous: 0, unmatched: 0, non_delegate: 0, concurrent_max: 0, unique_tokens: 0, ambiguous_tokens: 0, unmatched_tokens: 0 }

  for (const item of intervals) {
    const n = concurrency.get(item.id) || 0
    if (n > stats.concurrent_max) stats.concurrent_max = n
  }

  // Sweep: sort entries by ts, advance a start-sorted job pointer, keep an
  // active set pruned by end + tolerance. Amortized O((J + E) log J + matches).
  const sortedEntries = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.key)
    .slice()
    .sort((a, b) => (a.ts || 0) - (b.ts || 0))

  const active = []
  let cursor = 0

  for (const entry of sortedEntries) {
    const ts = Number(entry.ts) || 0
    if (entry.channel && entry.channel !== 'delegate') {
      perEntry.set(entry.key, { jobId: entry.jobId || null, matchedJobIds: [], concurrentJobs: 0, reason: REASONS.NOT_DELEGATE })
      stats.non_delegate++
      continue
    }
    while (cursor < matchable.length && matchable[cursor].startTs - tol.beforeMs <= ts) {
      active.push(matchable[cursor])
      cursor++
    }
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i].endTs + tol.afterMs < ts) active.splice(i, 1)
    }
    const matched = active.filter((interval) => windowContains(interval, ts, tol))
    stats.total++
    const tokens = Number(entry.totalTokens) || 0
    if (matched.length === 0) {
      stats.unmatched++
      stats.unmatched_tokens += tokens
      perEntry.set(entry.key, { jobId: null, matchedJobIds: [], concurrentJobs: 0, reason: REASONS.NO_WINDOW })
      continue
    }
    const overlapped = matched.some((interval) => (concurrency.get(interval.id) || 0) >= 2)
    const ambiguous = matched.length > 1 || overlapped
    if (ambiguous) {
      stats.ambiguous++
      stats.ambiguous_tokens += tokens
      perEntry.set(entry.key, {
        jobId: null,
        matchedJobIds: matched.map((interval) => interval.id),
        concurrentJobs: Math.max(...matched.map((interval) => concurrency.get(interval.id) || 0)),
        reason: REASONS.CONCURRENT,
      })
      continue
    }
    stats.unique++
    stats.unique_tokens += tokens
    const target = matched[0].id
    perEntry.set(entry.key, { jobId: target, matchedJobIds: [target], concurrentJobs: 0, reason: REASONS.UNIQUE })
    if (!perJob.has(target)) perJob.set(target, [])
    perJob.get(target).push(entry.key)
  }

  for (const interval of intervals) {
    if (!perJob.has(interval.id) && !interval.finished) perJob.set(interval.id, [])
  }

  const jobAttribution = new Map()
  for (const interval of intervals) {
    const concurrentJobs = concurrency.get(interval.id) || 0
    jobAttribution.set(interval.id, {
      concurrent_jobs: concurrentJobs,
      attributable: interval.finished && concurrentJobs <= 1,
      reason: interval.finished
        ? (concurrentJobs <= 1 ? REASONS.UNIQUE : REASONS.CONCURRENT)
        : 'job_still_open',
    })
  }

  return { perEntry, perJob, jobAttribution, stats }
}

module.exports = { DEFAULT_TOLERANCE, REASONS, buildJobIntervals, countConcurrentJobs, assignEntryAttribution }
