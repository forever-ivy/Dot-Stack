'use strict'

const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { VALID_EFFORTS, VALID_MODES, VALID_STRATEGIES, clampEffortToCap } = require('./config')
const { buildDiffsForChanges } = require('./diff')
const { decoratePromptForSubagentReplies, parseSubagentReplies } = require('./subagent-parser')
const {
  inferSubagentCount,
  inferTaskMode,
  findMatchingConversation,
  advanceStaleFollowup,
  buildLocalHistoryRecap,
} = require('./router')
const {
  parseInlineSubagents,
  normalizeSubagents,
  shouldUseLocalOrchestrator,
  executeLocalOrchestration,
} = require('./orchestrator')

class JobRunner extends EventEmitter {
  constructor({ bridgeClient, jobStore, settingsStore }) {
    super()
    this.bridgeClient = bridgeClient
    this.jobStore = jobStore
    this.settingsStore = settingsStore
    this.activeControllers = new Map()
  }

  _validateAndNormalizeInput(rawArgs = {}, { source = 'mcp' } = {}) {
    const settings = this.settingsStore.get()
    const usePanelOverride = source === 'mcp' && Boolean(settings.panel_override)

    const prompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt : ''
    if (!prompt.trim() || prompt.length > 32000) {
      throw new Error('prompt must be a non-empty string of 1–32000 characters')
    }

    const files = Array.isArray(rawArgs.files) ? rawArgs.files : []
    if (files.length > 20) {
      throw new Error('files cannot exceed 20 items')
    }
    let totalBytes = 0
    for (const f of files) {
      if (!f || typeof f.name !== 'string' || !f.name.trim() || typeof f.content !== 'string') {
        throw new Error('each file must have non-empty string name and string content')
      }
      totalBytes += Buffer.byteLength(f.content)
    }
    if (totalBytes > 512 * 1024) {
      throw new Error('files total size cannot exceed 512 KB')
    }

    // Count: when panel is 'auto' (default), infer from prompt / caller; when panel pins 1-4 & panel_override is on, use pinned count
    let count
    if (usePanelOverride && settings.default_count !== 'auto') {
      count = Number(settings.default_count)
    } else if (settings.default_count === 'auto') {
      count = inferSubagentCount(prompt, rawArgs.count)
    } else {
      count = rawArgs.count !== undefined ? Number(rawArgs.count) : Number(settings.default_count)
    }
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new Error('count must be an integer between 1 and 4')
    }

    // Mode: panel default is workspace_write (Diff) — safe fallback to readonly when no files are attached
    let mode
    if (usePanelOverride && settings.default_mode !== 'auto') {
      mode = settings.default_mode === 'workspace_write' && files.length === 0
        ? 'readonly'
        : settings.default_mode
    } else if (settings.default_mode === 'auto') {
      mode = inferTaskMode(prompt, files, rawArgs.mode)
    } else {
      const candidate = rawArgs.mode !== undefined ? rawArgs.mode : settings.default_mode
      mode = candidate === 'workspace_write' && files.length === 0 ? 'readonly' : candidate
    }
    if (!VALID_MODES.includes(mode)) {
      throw new Error(`mode must be one of: ${VALID_MODES.join(', ')}`)
    }
    if (mode === 'workspace_write' && files.length === 0) {
      throw new Error('workspace_write mode requires at least one file snapshot')
    }

    const model = usePanelOverride
      ? settings.default_model
      : (rawArgs.model !== undefined ? String(rawArgs.model).trim() : settings.default_model)
    if (!/^gpt-\d[\w.-]*$/.test(model)) {
      throw new Error('model must be a valid GPT text model id (e.g. gpt-6.3-astra)')
    }

    const requestedEffort = usePanelOverride
      ? settings.default_effort
      : (rawArgs.effort !== undefined ? rawArgs.effort : settings.default_effort)
    if (!VALID_EFFORTS.includes(requestedEffort)) {
      throw new Error(`effort must be one of: ${VALID_EFFORTS.join(', ')}`)
    }
    const { applied: appliedEffort, clamped: effortClamped } = clampEffortToCap(requestedEffort, settings.max_effort)

    const session = typeof rawArgs.session === 'string' && rawArgs.session.trim()
      ? rawArgs.session.trim().slice(0, 80)
      : null
    const forceNewSession = Boolean(rawArgs.new_session)

    let followup = rawArgs.followup !== undefined && rawArgs.followup !== '' && rawArgs.followup !== 'auto'
      ? String(rawArgs.followup).trim()
      : undefined
    let matchedSessionReason = null
    const allJobs = Object.values(this.jobStore.jobs || {})

    if (followup !== undefined) {
      if (!followup.startsWith('dot_')) {
        throw new Error('followup must be a dot_<uuid> chain id returned by a previous job')
      }
      const advanced = advanceStaleFollowup(followup, allJobs)
      if (advanced.advancedFrom) {
        followup = advanced.followup
        matchedSessionReason = 'advanced_chain'
      }
    } else if (!forceNewSession && settings.auto_match_session) {
      const matched = findMatchingConversation({ prompt, files, model, session, jobs: allJobs })
      if (matched) {
        followup = matched.followup
        matchedSessionReason = matched.reason
      }
    }

    const strategy = rawArgs.strategy !== undefined ? String(rawArgs.strategy).trim() : 'auto'
    if (!VALID_STRATEGIES.includes(strategy)) {
      throw new Error(`strategy must be one of: ${VALID_STRATEGIES.join(', ')}`)
    }

    const rawSubagents = Array.isArray(rawArgs.subagents) && rawArgs.subagents.length > 0
      ? rawArgs.subagents
      : parseInlineSubagents(prompt)

    const subagents = normalizeSubagents(rawSubagents, {
      defaultEffort: appliedEffort,
      maxEffort: settings.max_effort,
      defaultModel: model,
      defaultMode: mode,
      hasFiles: files.length > 0,
    })

    const orchDecision = shouldUseLocalOrchestrator({
      strategy,
      subagents,
      defaultStrategy: settings.default_strategy,
    })

    // If user explicitly chose parallel/pipeline without subagents array, auto-split count into N equal roles
    let finalSubagents = subagents
    if (orchDecision.useLocal && (!finalSubagents || finalSubagents.length === 0)) {
      finalSubagents = Array.from({ length: count }, (_, i) => ({
        index: i,
        role: orchDecision.mode === 'pipeline' ? `stage_${i + 1}` : `agent_${i + 1}`,
        slug: orchDecision.mode === 'pipeline' ? `stage_${i + 1}` : `agent_${i + 1}`,
        path: `/root/${orchDecision.mode === 'pipeline' ? `stage_${i + 1}` : `agent_${i + 1}`}`,
        prompt: `Handle perspective #${i + 1} of ${count} for the overall task.`,
        requestedEffort: appliedEffort,
        effort: appliedEffort,
        effortClamped: effortClamped,
        model,
        mode,
      }))
    }

    const effectiveCount = finalSubagents ? finalSubagents.length : count
    const synthesize = rawArgs.synthesize !== undefined
      ? Boolean(rawArgs.synthesize)
      : (orchDecision.mode === 'parallel')
    const synthReq = rawArgs.synthesis_effort || settings.synthesis_effort || 'low'
    const synthesisEffort = clampEffortToCap(
      VALID_EFFORTS.includes(synthReq) ? synthReq : 'low',
      settings.max_effort,
    ).applied

    const includeFullContent = rawArgs.include_full_content !== undefined ? Boolean(rawArgs.include_full_content) : true
    const structuredReplies = usePanelOverride
      ? Boolean(settings.structured_subagent_replies)
      : (rawArgs.structured_subagent_replies !== undefined
          ? Boolean(rawArgs.structured_subagent_replies)
          : settings.structured_subagent_replies)

    return {
      prompt,
      count: effectiveCount,
      mode,
      model,
      requestedEffort,
      appliedEffort,
      effortClamped,
      panelOverridden: usePanelOverride,
      strategy: orchDecision.mode,
      useLocalOrchestrator: orchDecision.useLocal,
      subagents: finalSubagents,
      synthesize,
      synthesisEffort,
      session,
      matchedSessionReason,
      files,
      followup,
      includeFullContent,
      structuredReplies,
      settings,
    }
  }

  submit(rawArgs, { source = 'mcp' } = {}) {
    const norm = this._validateAndNormalizeInput(rawArgs, { source })
    const runningCount = this.jobStore.countRunning()
    if (runningCount >= norm.settings.max_concurrency) {
      const ids = this.jobStore.getRunningIds()
      const err = new Error(
        `Concurrency limit reached (${runningCount}/${norm.settings.max_concurrency} running). Active jobs: ${ids.join(', ')}. Wait or call dot_cancel first.`
      )
      err.code = 'CONCURRENCY_LIMIT'
      err.activeJobIds = ids
      throw err
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const job = this.jobStore.create({
      id,
      source,
      status: 'running',
      createdAt: now,
      startedAt: now,
      lastEventAt: now,
      promptHead: norm.prompt.slice(0, 140),
      prompt: norm.prompt,
      args: {
        count: norm.count,
        model: norm.model,
        effort: norm.subagents && norm.useLocalOrchestrator
          ? [...new Set(norm.subagents.map(s => s.effort))].join('/')
          : norm.appliedEffort,
        requestedEffort: norm.requestedEffort,
        effortClamped: norm.effortClamped,
        panelOverridden: norm.panelOverridden,
        strategy: norm.strategy,
        subagentsMeta: norm.subagents ? norm.subagents.map(s => ({ role: s.role, effort: s.effort, mode: s.mode })) : null,
        mode: norm.mode,
        session: norm.session,
        matchedSessionReason: norm.matchedSessionReason,
        followup: norm.followup || null,
        include_full_content: norm.includeFullContent,
        files: norm.files,
      },
      progress: [],
      agents: [],
      result: null,
      error: null,
    })

    this._emit('job_created', this.formatJob(job))
    this._execute(job.id, norm).catch(() => {})
    return job
  }

  async _execute(jobId, norm) {
    const controller = new AbortController()
    this.activeControllers.set(jobId, controller)

    const agentMap = new Map()

    // Branch A: Local Orchestrator (per-subagent effort, parallel fan-out or sequential pipeline)
    if (norm.useLocalOrchestrator && norm.subagents && norm.subagents.length > 0) {
      try {
        const orchestrated = await executeLocalOrchestration({
          bridgeClient: this.bridgeClient,
          orchestrationMode: norm.strategy === 'pipeline' ? 'pipeline' : 'parallel',
          overallPrompt: norm.prompt,
          subagents: norm.subagents,
          files: norm.files,
          followup: norm.followup,
          synthesize: norm.synthesize,
          synthesisEffort: norm.synthesisEffort,
          model: norm.model,
          signal: controller.signal,
          jobTimeoutMs: norm.settings.job_timeout_ms,
          idleTimeoutMs: norm.settings.idle_timeout_ms,
          onAgent: agent => {
            const job = this.jobStore.get(jobId)
            if (!job || job.status !== 'running') return
            job.lastEventAt = new Date().toISOString()
            agentMap.set(agent.id, agent)
            job.agents = [...agentMap.values()]
            this.jobStore.save()
            this._emit('job_agent', { job_id: jobId, agent, agents: job.agents })
          },
          onProgress: text => {
            const job = this.jobStore.get(jobId)
            if (!job || job.status !== 'running') return
            const ts = new Date().toISOString()
            job.lastEventAt = ts
            job.progress = [...(job.progress || []), { ts, text }].slice(-40)
            this.jobStore.save()
            this._emit('job_progress', { job_id: jobId, ts, text })
          },
        })

        const updated = this.jobStore.update(jobId, {
          status: 'done',
          agents: orchestrated.agents,
          result: orchestrated,
          lastEventAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        })
        if (updated) this._emit('job_done', this.formatJob(updated))
      } catch (err) {
        const current = this.jobStore.get(jobId)
        if (!current) return
        if (current.status === 'cancelled' || err?.code === 'ABORT_ERR') {
          const updated = this.jobStore.update(jobId, {
            status: 'cancelled',
            error: current.error || 'cancelled by user',
            finishedAt: current.finishedAt || new Date().toISOString(),
          })
          if (updated) this._emit('job_cancelled', this.formatJob(updated))
        } else {
          const updated = this.jobStore.update(jobId, {
            status: 'error',
            error: err?.message || String(err),
            finishedAt: new Date().toISOString(),
          })
          if (updated) this._emit('job_error', this.formatJob(updated))
        }
      } finally {
        this.activeControllers.delete(jobId)
      }
      return
    }

    // Branch B: Standard single-session cloud delegation
    const bridgePrompt = decoratePromptForSubagentReplies(norm.prompt, {
      enabled: norm.structuredReplies,
      count: norm.count,
    })

    const bridgePayload = {
      prompt: bridgePrompt,
      count: norm.count,
      model: norm.model,
      effort: norm.appliedEffort,
      mode: norm.mode,
      files: norm.files,
    }
    if (norm.followup) bridgePayload.followup = norm.followup

    const streamOpts = {
      signal: controller.signal,
      jobTimeoutMs: norm.settings.job_timeout_ms,
      idleTimeoutMs: norm.settings.idle_timeout_ms,
      onEvent: ev => {
        const job = this.jobStore.get(jobId)
        if (!job || job.status !== 'running') return
        const ts = new Date().toISOString()
        job.lastEventAt = ts

        if (ev.type === 'progress' && ev.text) {
          job.progress = [...(job.progress || []), { ts, text: ev.text }].slice(-30)
          this.jobStore.save()
          this._emit('job_progress', { job_id: jobId, ts, text: ev.text })
        } else if (ev.type === 'agent' && ev.agent) {
          const a = ev.agent
          const key = a.id || a.path || `agent_${agentMap.size + 1}`
          const prev = agentMap.get(key) || {}
          const startedAt = prev.startedAt || ts
          const completedAt = a.status === 'completed' ? ts : (prev.completedAt || null)
          const durationMs = completedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)) : null
          const merged = {
            id: a.id || prev.id || key,
            path: a.path || prev.path || '',
            status: a.status || prev.status || 'started',
            model: a.model || prev.model || norm.model,
            effort: a.effort || prev.effort || norm.appliedEffort,
            startedAt,
            completedAt,
            duration_ms: durationMs,
          }
          agentMap.set(key, merged)
          job.agents = [...agentMap.values()]
          this.jobStore.save()
          this._emit('job_agent', { job_id: jobId, agent: merged, agents: job.agents })
        }
      },
    }

    try {
      let rawResult
      try {
        rawResult = await this.bridgeClient.delegateStream(bridgePayload, streamOpts)
      } catch (firstErr) {
        // Seamless recovery when upstream bridge rejects an expired/consumed followup chain
        if (bridgePayload.followup && /上次任务不可用/.test(firstErr?.message || '')) {
          const recap = buildLocalHistoryRecap(bridgePayload.followup, Object.values(this.jobStore.jobs || {}))
          const recoveredPrompt = recap
            ? `${recap}${bridgePayload.prompt}`.slice(0, 32000)
            : bridgePayload.prompt
          const retryPayload = { ...bridgePayload, prompt: recoveredPrompt }
          delete retryPayload.followup
          const job = this.jobStore.get(jobId)
          if (job) {
            job.args.matchedSessionReason = recap ? 'recovered_local_recap' : 'fresh_after_expired_followup'
            this.jobStore.save()
          }
          rawResult = await this.bridgeClient.delegateStream(retryPayload, streamOpts)
        } else {
          throw firstErr
        }
      }

      // Merge final upstream agents with our tracked timing metadata
      const finalAgents = Array.isArray(rawResult.agents) && rawResult.agents.length > 0
        ? rawResult.agents.map(a => {
            const tracked = agentMap.get(a.id) || {}
            return {
              id: a.id || tracked.id || '',
              path: a.path || tracked.path || '',
              status: a.status || tracked.status || 'completed',
              model: a.model || tracked.model || rawResult.model || norm.model,
              effort: a.effort || tracked.effort || norm.appliedEffort,
              startedAt: tracked.startedAt || null,
              completedAt: tracked.completedAt || new Date().toISOString(),
              duration_ms: tracked.duration_ms ?? null,
            }
          })
        : [...agentMap.values()]

      const diffs = norm.mode === 'workspace_write'
        ? buildDiffsForChanges(norm.files, rawResult.changes || [])
        : []

      const parsedReplies = parseSubagentReplies(rawResult.summary || '', finalAgents)

      const enrichedResult = {
        summary: rawResult.summary || '',
        consolidated_summary: parsedReplies.consolidated_summary,
        subagent_replies: parsedReplies.subagent_replies,
        changes: rawResult.changes || [],
        diffs,
        followup: rawResult.followup || null,
        agents: finalAgents,
        model: rawResult.model || norm.model,
        requestedEffort: rawResult.requestedEffort || norm.appliedEffort,
      }

      const updated = this.jobStore.update(jobId, {
        status: 'done',
        agents: finalAgents,
        result: enrichedResult,
        lastEventAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      })
      if (updated) this._emit('job_done', this.formatJob(updated))
    } catch (err) {
      const current = this.jobStore.get(jobId)
      if (!current) return
      // Respect explicit cancel status
      if (current.status === 'cancelled' || err?.code === 'ABORT_ERR') {
        const updated = this.jobStore.update(jobId, {
          status: 'cancelled',
          error: current.error || 'cancelled by user',
          finishedAt: current.finishedAt || new Date().toISOString(),
        })
        if (updated) this._emit('job_cancelled', this.formatJob(updated))
      } else {
        const updated = this.jobStore.update(jobId, {
          status: 'error',
          error: err?.message || String(err),
          finishedAt: new Date().toISOString(),
        })
        if (updated) this._emit('job_error', this.formatJob(updated))
      }
    } finally {
      this.activeControllers.delete(jobId)
    }
  }

  waitForJob(jobId, waitSeconds = 0) {
    const clampedSec = Math.min(25, Math.max(0, Number(waitSeconds) || 0))
    const job = this.jobStore.get(jobId)
    if (!job || job.status !== 'running' || clampedSec <= 0) {
      return Promise.resolve(job)
    }
    return new Promise(resolve => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.off('event', onEvt)
        resolve(this.jobStore.get(jobId))
      }
      const onEvt = evt => {
        if (!['job_done', 'job_error', 'job_cancelled'].includes(evt.type)) return
        if (evt.payload?.job_id === jobId) finish()
      }
      const timer = setTimeout(finish, clampedSec * 1000)
      timer.unref?.()
      this.on('event', onEvt)
      // Re-check in case job finished between initial check and listener registration
      const latest = this.jobStore.get(jobId)
      if (!latest || latest.status !== 'running') finish()
    })
  }

  cancel(jobId, reason = 'cancelled by user') {
    const job = this.jobStore.get(jobId)
    if (!job) return { ok: false, status: 'unknown', job_id: jobId }
    if (job.status !== 'running') {
      return { ok: false, status: job.status, job_id: jobId, message: `Job is already ${job.status}` }
    }
    this.jobStore.update(jobId, {
      status: 'cancelled',
      error: reason,
      finishedAt: new Date().toISOString(),
    })
    const ctl = this.activeControllers.get(jobId)
    if (ctl) ctl.abort()
    this._emit('job_cancelled', this.formatJob(this.jobStore.get(jobId)))
    return { ok: true, status: 'cancelled', job_id: jobId }
  }

  cancelAll(reason = 'server shutting down') {
    for (const [id, ctl] of this.activeControllers.entries()) {
      const job = this.jobStore.get(id)
      if (job && job.status === 'running') {
        this.jobStore.update(id, {
          status: 'interrupted',
          error: reason,
          finishedAt: new Date().toISOString(),
        })
      }
      ctl.abort()
    }
    this.activeControllers.clear()
    this.jobStore.markAllRunningInterrupted(reason)
  }

  formatJob(job, { includeFullContent } = {}) {
    if (!job) return null
    const now = Date.now()
    const startTs = Date.parse(job.startedAt || job.createdAt || '') || now
    const endTs = job.finishedAt ? Date.parse(job.finishedAt) : now
    const elapsedSeconds = Math.max(0, Math.round((endTs - startTs) / 1000))
    const lastEventTs = Date.parse(job.lastEventAt || job.startedAt || job.createdAt || '') || startTs
    const lastEventSecondsAgo = job.status === 'running' ? Math.max(0, Math.round((now - lastEventTs) / 1000)) : 0

    const agents = Array.isArray(job.agents) ? job.agents : []
    const agentsCompleted = agents.filter(a => a.status === 'completed').length

    const showFull = includeFullContent !== undefined
      ? includeFullContent
      : (job.args?.include_full_content !== false)

    let resultOut = job.result || null
    if (resultOut && !showFull && Array.isArray(resultOut.changes) && resultOut.changes.length > 0) {
      resultOut = {
        ...resultOut,
        changes: resultOut.changes.map(c => ({ name: c.name, bytes: Buffer.byteLength(c.content || '') })),
      }
    }

    return {
      job_id: job.id,
      source: job.source || 'mcp',
      status: job.status,
      created_at: job.createdAt,
      finished_at: job.finishedAt || null,
      elapsed_seconds: elapsedSeconds,
      last_event_seconds_ago: lastEventSecondsAgo,
      task: job.promptHead || '',
      prompt: job.prompt || job.promptHead || '',
      model: job.args?.model || null,
      effort: job.args?.effort || null,
      requested_effort: job.args?.requestedEffort || job.args?.effort || null,
      effort_clamped: Boolean(job.args?.effortClamped),
      panel_overridden: Boolean(job.args?.panelOverridden),
      strategy: job.args?.strategy || 'cloud',
      subagents_meta: job.args?.subagentsMeta || null,
      count: job.args?.count || null,
      mode: job.args?.mode || 'readonly',
      session: job.args?.session || null,
      matched_session_reason: job.args?.matchedSessionReason || null,
      parent_followup: job.args?.followup || null,
      files: job.args?.filesMeta || [],
      progress: job.progress || [],
      agents,
      agents_seen: agents.length,
      agents_completed: agentsCompleted,
      followup: resultOut?.followup || null,
      result: resultOut,
      error: job.error || null,
    }
  }

  formatJobSummary(job) {
    const f = this.formatJob(job)
    return {
      job_id: f.job_id,
      source: f.source,
      status: f.status,
      elapsed_seconds: f.elapsed_seconds,
      effort: f.effort,
      count: f.count,
      mode: f.mode,
      agents_summary: `${f.agents_completed}/${f.agents_seen || f.count || 0}`,
      followup: f.followup,
      task: f.task,
      created_at: f.created_at,
    }
  }

  _emit(type, payload) {
    this.emit('event', { type, payload, ts: new Date().toISOString() })
  }
}

module.exports = { JobRunner }
