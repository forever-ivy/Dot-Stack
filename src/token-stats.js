'use strict'

const fs = require('node:fs')
const { atomicWriteJson, EFFORT_RANK } = require('./config')

const MAX_LEDGER_ENTRIES = 2500

const { assignEntryAttribution, REASONS: ATTRIBUTION_REASONS } = require('./token-attribution')

// Approximate OpenAI 5h rolling quota weight per effort tier for visual quota-pressure indicator
const EFFORT_QUOTA_WEIGHT = {
  low: 0.5,
  medium: 1.0,
  high: 1.8,
  xhigh: 3.2,
  max: 5.0,
  ultra: 7.0,
  persistent: 9.0,
}

function classifyChannel(entry) {
  if (entry.source === 'job_estimate') return 'delegate'
  const toolCalls = Number(entry.clientToolCalls || 0)
  const agentsSeen = Number(entry.agentsSeen || 0)
  if (agentsSeen > 0) return 'delegate'
  if (toolCalls > 0) return 'v1'
  if (entry.reportedStatus === 'TURN_STATUS_COMPLETED') return 'delegate'
  return 'v1'
}

function makeEntryKey(e) {
  return `${e.at || ''}|${e.model || ''}|${e.inputTokens || 0}|${e.outputTokens || 0}|${e.durationMs || 0}`
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || !raw.at) return null
  const ts = Date.parse(raw.at)
  if (!Number.isFinite(ts) || ts <= 0) return null
  const inputTokens = Math.max(0, Number(raw.inputTokens || 0))
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, Number(raw.cachedInputTokens || 0)))
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
  const rawOutputTokens = Math.max(0, Number(raw.outputTokens || 0))
  const rawReasoningTokens = Math.max(0, Number(raw.reasoningOutputTokens ?? raw.reasoningTokens ?? 0))
  // In OpenAI Responses/Chat usage, outputTokens already includes reasoningOutputTokens (output_tokens_details.reasoning_tokens)
  const outputTokens = Math.max(rawOutputTokens, rawReasoningTokens)
  const reasoningTokens = Math.min(outputTokens, rawReasoningTokens)
  const visibleOutputTokens = Math.max(0, outputTokens - reasoningTokens)
  const totalTokens = raw.totalTokens
    ? Math.max(inputTokens + outputTokens, Number(raw.totalTokens))
    : inputTokens + outputTokens
  const model = String(raw.model || raw.requestedModel || 'gpt-6.3-astra')
  const requestedModel = String(raw.requestedModel || model)
  const effort = String(raw.requestedEffort || raw.effort || 'high')
  const downgraded = model.toLowerCase() !== requestedModel.toLowerCase() && model.toLowerCase().includes('luna')

  return {
    key: makeEntryKey(raw),
    at: new Date(ts).toISOString(),
    ts,
    channel: raw.channel || classifyChannel(raw),
    usageSource: raw.usageSource || 'upstream',
    model,
    requestedModel,
    downgraded,
    effort,
    durationMs: Math.max(0, Number(raw.durationMs || 0)),
    agentsSeen: Math.max(0, Number(raw.agentsSeen || 0)),
    clientToolCalls: Math.max(0, Number(raw.clientToolCalls || 0)),
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    visibleOutputTokens,
    reasoningTokens,
    totalTokens,
    jobId: raw.jobId || null,
  }
}

class TokenStatsEngine {
  constructor({ ledgerFile = null, magpieStateFile = null, jobStore = null } = {}) {
    this.ledgerFile = ledgerFile
    this.magpieStateFile = magpieStateFile
    this.jobStore = jobStore
    this.entries = new Map()
    this._loadLedger()
  }

  _loadLedger() {
    if (!this.ledgerFile) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8'))
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const norm = normalizeEntry(item)
          if (norm) this.entries.set(norm.key, norm)
        }
      }
    } catch {}
  }

  _saveLedger() {
    if (!this.ledgerFile) return
    try {
      const sorted = [...this.entries.values()]
        .sort((a, b) => a.ts - b.ts)
        .slice(-MAX_LEDGER_ENTRIES)
      if (sorted.length < this.entries.size) {
        this.entries = new Map(sorted.map(e => [e.key, e]))
      }
      atomicWriteJson(this.ledgerFile, sorted)
    } catch {}
  }

  syncUpstream() {
    let added = false
    if (this.magpieStateFile && fs.existsSync(this.magpieStateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.magpieStateFile, 'utf8'))
        const hist = Array.isArray(parsed?.usageHistory) ? parsed.usageHistory : []
        for (const h of hist) {
          const norm = normalizeEntry(h)
          if (norm && !this.entries.has(norm.key)) {
            this.entries.set(norm.key, norm)
            added = true
          }
        }
      } catch {}
    }

    // Fallback: synthesize lightweight estimates for isolated environments,
    // and stamp attribution metadata (concurrent_jobs / unattributable / reason)
    // on both the deduped ledger entries and the per-job usage snapshot.
    if (this.jobStore) {
      const jobs = Object.values(this.jobStore.jobs || {})
      const allEntries = [...this.entries.values()]
      const attribution = assignEntryAttribution({ entries: allEntries, jobs, now: Date.now() })

      for (const [key, verdict] of attribution.perEntry) {
        const entry = this.entries.get(key)
        if (!entry) continue
        if (verdict.reason === ATTRIBUTION_REASONS.NOT_DELEGATE) continue
        entry.concurrent_jobs = verdict.concurrentJobs
        entry.attribution_reason = verdict.reason
        entry.unattributable = verdict.reason === ATTRIBUTION_REASONS.CONCURRENT
        if (verdict.reason === ATTRIBUTION_REASONS.UNIQUE) {
          if (entry.jobId !== verdict.jobId) {
            entry.jobId = verdict.jobId
            added = true
          }
        } else if (verdict.reason === ATTRIBUTION_REASONS.CONCURRENT) {
          if (entry.jobId) {
            entry.jobId = null
            added = true
          }
        }
      }

      // Every entry the window matched, keyed by the job it fell inside, so the
      // per-job snapshot keeps the historical tolerance-based totals.
      const matchedByJob = new Map()
      for (const [key, verdict] of attribution.perEntry) {
        for (const jobId of verdict.matchedJobIds) {
          if (!matchedByJob.has(jobId)) matchedByJob.set(jobId, [])
          matchedByJob.get(jobId).push(key)
        }
      }

      for (const j of jobs) {
        if (!j || j.status === 'running' || !j.finishedAt) continue
        const meta = attribution.jobAttribution.get(j.id) || null
        const keys = matchedByJob.get(j.id) || []
        const ambiguousEntries = keys.filter((key) => attribution.perEntry.get(key)?.reason === ATTRIBUTION_REASONS.CONCURRENT).length
        j.attribution = {
          concurrent_jobs: meta ? meta.concurrent_jobs : 0,
          attributable: meta ? meta.attributable : false,
          ambiguous_entries: ambiguousEntries,
          unattributable: ambiguousEntries > 0 || (meta ? meta.concurrent_jobs > 0 : false),
        }
        if (keys.length > 0) {
          // Ambiguous entries stay in the unattributable bucket: they are never
          // summed into a single job token_usage, or two jobs would both claim
          // the same upstream turn.
          const uniqueKeys = keys.filter((key) => attribution.perEntry.get(key)?.reason !== ATTRIBUTION_REASONS.CONCURRENT)
          j.tokenUsage = summarizeJobEntries(uniqueKeys.map((key) => this.entries.get(key)).filter(Boolean))
        } else if (j.status === 'done' && (!this.magpieStateFile || !fs.existsSync(this.magpieStateFile))) {
          const finTs = Date.parse(j.finishedAt) || 0
          const startTs = Date.parse(j.startedAt || j.createdAt || '') || finTs
          const estKey = `est|${j.id}`
          if (!this.entries.has(estKey)) {
            const inBytes = (j.packingReport?.total_bytes || 0) + Buffer.byteLength(j.prompt || '')
            const outBytes = Buffer.byteLength(j.result?.summary || '')
            const inputTokens = Math.max(32, Math.round(inBytes / 3.6))
            const outputTokens = Math.max(16, Math.round(outBytes / 3.6))
            const firstEffort = String(j.args?.effort || 'high').split('/')[0]
            const est = normalizeEntry({
              at: j.finishedAt,
              model: j.result?.model || j.args?.model || 'gpt-6.3-astra',
              requestedModel: j.args?.model || 'gpt-6.3-astra',
              requestedEffort: firstEffort,
              usageSource: 'estimated',
              source: 'job_estimate',
              channel: 'delegate',
              durationMs: Math.max(0, finTs - startTs),
              agentsSeen: j.args?.count || 1,
              inputTokens,
              cachedInputTokens: 0,
              outputTokens,
              reasoningOutputTokens: 0,
              jobId: j.id,
            })
            if (est) {
              est.key = estKey
              this.entries.set(estKey, est)
              j.tokenUsage = summarizeJobEntries([est])
              added = true
            }
          }
        }
      }
    }

    if (added) this._saveLedger()
  }

  recordCompletedJob(job) {
    if (!job || job.status !== 'done' || !job.finishedAt) return null
    // If magpieStateFile is actively used and has a matching recent upstream record, let syncUpstream handle it
    this.syncUpstream()
    if (job.tokenUsage && job.tokenUsage.total_tokens > 0) return job.tokenUsage
    const estKey = `est|${job.id}`
    if (this.entries.has(estKey)) return job.tokenUsage || null
    const finTs = Date.parse(job.finishedAt) || Date.now()
    const startTs = Date.parse(job.startedAt || job.createdAt || '') || finTs
    const inBytes = (job.packingReport?.total_bytes || 0) + Buffer.byteLength(job.prompt || '')
    const outBytes = Buffer.byteLength(job.result?.summary || '')
    const inputTokens = Math.max(32, Math.round(inBytes / 3.4))
    const outputTokens = Math.max(16, Math.round(outBytes / 3.4))
    const firstEffort = String(job.result?.requestedEffort || job.args?.effort || 'persistent').split('/')[0]
    const est = normalizeEntry({
      at: job.finishedAt,
      model: job.result?.model || job.args?.model || 'gpt-6.3-astra',
      requestedModel: job.args?.model || 'gpt-6.3-astra',
      requestedEffort: firstEffort,
      usageSource: 'estimated',
      source: 'job_estimate',
      channel: 'delegate',
      durationMs: Math.max(0, finTs - startTs),
      agentsSeen: (Array.isArray(job.agents) && job.agents.length) || job.args?.count || 1,
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      jobId: job.id,
    })
    if (est) {
      est.key = estKey
      this.entries.set(estKey, est)
      job.tokenUsage = summarizeJobEntries([est])
      this._saveLedger()
    }
    return job.tokenUsage || null
  }

  getJobUsage(job) {
    if (!job) return null
    if (job.tokenUsage) return job.tokenUsage
    if (job.status === 'running' || !job.finishedAt) return null
    this.syncUpstream()
    return job.tokenUsage || null
  }

  getAnalytics({ window = '24h' } = {}) {
    this.syncUpstream()
    const now = Date.now()
    const windowMsMap = {
      '5h': 5 * 3600 * 1000,
      '24h': 24 * 3600 * 1000,
      '7d': 7 * 24 * 3600 * 1000,
      'all': Infinity,
    }
    const winKey = windowMsMap[window] ? window : '24h'
    const winMs = windowMsMap[winKey]
    const cutoff = winMs === Infinity ? 0 : (now - winMs)

    const allSorted = [...this.entries.values()].sort((a, b) => a.ts - b.ts)
    const filtered = allSorted.filter(e => e.ts >= cutoff)
    const rolling5h = allSorted.filter(e => e.ts >= (now - 5 * 3600 * 1000))

    // Aggregate KPIs
    let totalTokens = 0
    let inputTokens = 0
    let cachedInputTokens = 0
    let uncachedInputTokens = 0
    let outputTokens = 0
    let visibleOutputTokens = 0
    let reasoningTokens = 0
    let delegateTokens = 0
    let v1Tokens = 0
    let delegateTurns = 0
    let v1Turns = 0
    let downgradeCount = 0
    let totalDurationMs = 0

    for (const e of filtered) {
      totalTokens += e.totalTokens
      inputTokens += e.inputTokens
      cachedInputTokens += e.cachedInputTokens
      uncachedInputTokens += e.uncachedInputTokens
      outputTokens += e.outputTokens
      visibleOutputTokens += e.visibleOutputTokens
      reasoningTokens += e.reasoningTokens
      totalDurationMs += e.durationMs
      if (e.downgraded) downgradeCount++
      if (e.channel === 'delegate') {
        delegateTokens += e.totalTokens
        delegateTurns++
      } else {
        v1Tokens += e.totalTokens
        v1Turns++
      }
    }

    // Delta saved KB from multi-turn readonly deduplication in jobs
    let deltaSavedKb = 0
    let deltaHits = 0
    if (this.jobStore) {
      for (const j of Object.values(this.jobStore.jobs || {})) {
        const ts = Date.parse(j?.finishedAt || j?.createdAt || '') || 0
        if (ts >= cutoff && j?.packingReport?.delta_saved_kb > 0) {
          deltaSavedKb += j.packingReport.delta_saved_kb
          deltaHits++
        }
      }
    }

    // 5h rolling quota window metrics
    let rolling5hWeight = 0
    let rolling5hTokens = 0
    for (const e of rolling5h) {
      rolling5hTokens += e.totalTokens
      rolling5hWeight += EFFORT_QUOTA_WEIGHT[e.effort] || 1.5
    }

    // Time-series bucketing
    const timeline = buildTimelineBuckets(filtered, winKey, now)

    // By-effort distribution
    const effortMap = new Map()
    for (const e of filtered) {
      const prev = effortMap.get(e.effort) || {
        effort: e.effort,
        turns: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        outputAndReasoningTokens: 0,
        rank: EFFORT_RANK[e.effort] ?? 99,
      }
      prev.turns++
      prev.totalTokens += e.totalTokens
      prev.cachedInputTokens += e.cachedInputTokens
      prev.uncachedInputTokens += e.uncachedInputTokens
      prev.outputAndReasoningTokens += e.outputTokens
      effortMap.set(e.effort, prev)
    }
    const byEffort = [...effortMap.values()]
      .sort((a, b) => a.rank - b.rank)
      .map(item => ({
        ...item,
        sharePct: totalTokens > 0 ? Math.round((item.totalTokens / totalTokens) * 1000) / 10 : 0,
      }))

    // By-model distribution
    const modelMap = new Map()
    for (const e of filtered) {
      const prev = modelMap.get(e.model) || { model: e.model, turns: 0, totalTokens: 0, downgraded: e.downgraded }
      prev.turns++
      prev.totalTokens += e.totalTokens
      modelMap.set(e.model, prev)
    }
    const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens)

    let unattributableTurns = 0
    let unattributableTokens = 0
    let concurrentJobsMax = 0
    for (const e of filtered) {
      if (e.unattributable) {
        unattributableTurns++
        unattributableTokens += e.totalTokens
      }
      const jobs = Number(e.concurrent_jobs) || 0
      if (jobs > concurrentJobsMax) concurrentJobsMax = jobs
    }

    const cacheHitRate = inputTokens > 0
      ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10
      : 0

    return {
      window: winKey,
      updated_at: new Date(now).toISOString(),
      kpis: {
        turns: filtered.length,
        delegate_turns: delegateTurns,
        v1_turns: v1Turns,
        total_tokens: totalTokens,
        input_tokens: inputTokens,
        cached_input_tokens: cachedInputTokens,
        uncached_input_tokens: uncachedInputTokens,
        output_tokens: outputTokens,
        visible_output_tokens: visibleOutputTokens,
        reasoning_tokens: reasoningTokens,
        cache_hit_rate: cacheHitRate,
        concurrent_jobs: concurrentJobsMax,
        unattributable_turns: unattributableTurns,
        unattributable_tokens: unattributableTokens,
        delta_saved_kb: Math.round(deltaSavedKb * 10) / 10,
        delta_hits: deltaHits,
        delegate_tokens: delegateTokens,
        v1_tokens: v1Tokens,
        downgrade_count: downgradeCount,
        avg_duration_sec: filtered.length > 0 ? Math.round((totalDurationMs / filtered.length) / 100) / 10 : 0,
      },
      rolling_5h: {
        turns: rolling5h.length,
        delegate_turns: rolling5h.filter(e => e.channel === 'delegate').length,
        v1_turns: rolling5h.filter(e => e.channel === 'v1').length,
        total_tokens: rolling5hTokens,
        weighted_load: Math.round(rolling5hWeight * 10) / 10,
      },
      timeline,
      by_effort: byEffort,
      by_model: byModel,
      recent_turns: [...filtered].reverse().slice(0, 25),
    }
  }
}

function summarizeJobEntries(entries) {
  let input = 0
  let cached = 0
  let output = 0
  let reasoning = 0
  for (const e of entries) {
    input += e.inputTokens
    cached += e.cachedInputTokens
    output += e.outputTokens
    reasoning += e.reasoningTokens
  }
  const total = input + output
  return {
    turns: entries.length,
    input_tokens: input,
    cached_input_tokens: cached,
    uncached_input_tokens: Math.max(0, input - cached),
    output_tokens: output,
    visible_output_tokens: Math.max(0, output - reasoning),
    reasoning_tokens: reasoning,
    total_tokens: total,
    cache_hit_rate: input > 0 ? Math.round((cached / input) * 1000) / 10 : 0,
    estimated: entries.every(e => e.usageSource === 'estimated'),
  }
}

function buildTimelineBuckets(entries, winKey, now) {
  let bucketMs
  let bucketCount
  let labelFmt

  if (winKey === '5h') {
    bucketMs = 15 * 60 * 1000 // 20 buckets of 15 min
    bucketCount = 20
    labelFmt = ts => {
      const d = new Date(ts)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
  } else if (winKey === '24h') {
    bucketMs = 3600 * 1000 // 24 hourly buckets
    bucketCount = 24
    labelFmt = ts => `${String(new Date(ts).getHours()).padStart(2, '0')}:00`
  } else if (winKey === '7d') {
    bucketMs = 6 * 3600 * 1000 // 28 6-hour buckets
    bucketCount = 28
    labelFmt = ts => {
      const d = new Date(ts)
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}h`
    }
  } else {
    // 'all': adaptive 16 buckets across observed span (min 1h)
    const minTs = entries.length > 0 ? entries[0].ts : (now - 24 * 3600 * 1000)
    const span = Math.max(6 * 3600 * 1000, now - minTs + 60000)
    bucketCount = 16
    bucketMs = Math.ceil(span / bucketCount)
    labelFmt = ts => {
      const d = new Date(ts)
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
  }

  const endAligned = Math.ceil(now / bucketMs) * bucketMs
  const startAligned = endAligned - bucketCount * bucketMs
  const buckets = Array.from({ length: bucketCount }, (_, i) => {
    const bStart = startAligned + i * bucketMs
    return {
      ts: bStart,
      label: labelFmt(bStart),
      turns: 0,
      cached_input: 0,
      uncached_input: 0,
      visible_output: 0,
      reasoning_output: 0,
      output_and_reasoning: 0,
      total: 0,
      delegate_tokens: 0,
      v1_tokens: 0,
    }
  })

  for (const e of entries) {
    const idx = Math.floor((e.ts - startAligned) / bucketMs)
    if (idx >= 0 && idx < bucketCount) {
      const b = buckets[idx]
      b.turns++
      b.cached_input += e.cachedInputTokens
      b.uncached_input += e.uncachedInputTokens
      b.visible_output += e.visibleOutputTokens
      b.reasoning_output += e.reasoningTokens
      b.output_and_reasoning += e.outputTokens
      b.total += e.totalTokens
      if (e.channel === 'delegate') b.delegate_tokens += e.totalTokens
      else b.v1_tokens += e.totalTokens
    }
  }

  return buckets
}

module.exports = { TokenStatsEngine }
