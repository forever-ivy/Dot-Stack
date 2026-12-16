'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { atomicWriteJson, VALID_EFFORTS, VALID_MODES, VALID_STRATEGIES, clampEffortToCap, effectiveTimeoutsForEffort, detectModelDowngrade } = require('./config')
const { buildDiffsForChanges } = require('./diff')
const { preflightCloudChannel, classifyNativeError, isRetriableFailure } = require('./native-routing')
const { decoratePromptForSubagentReplies, parseSubagentReplies } = require('./subagent-parser')
const {
  inferSubagentCount,
  inferTaskEffort,
  inferTaskMode,
  findMatchingConversation,
  findJobByFollowup,
  advanceStaleFollowup,
  buildLocalHistoryRecap,
} = require('./router')
const {
  parseInlineSubagents,
  normalizeSubagents,
  shouldUseLocalOrchestrator,
  buildCloudRolePackPrompt,
  executeLocalOrchestration,
} = require('./orchestrator')
const { buildWriteScopeNotice, filterEditableChanges } = require('./write-scope')
const { assertAuthorizedWorkspaceRoot, assertAuthorizedTarget, resolveEffectiveAllowedRoots } = require('./allowed-roots')
const {
  packWorkspaceContext,
  buildDeltaReadonlyPayload,
  resolveWorkspaceRoot,
  resolveInsideWorkspace,
  sha256,
} = require('./context-packer')
const { resolvePreset } = require('./presets')

function finalizeStrandedAgents(agents, finalStatus, finishedAt) {
  if (!Array.isArray(agents) || agents.length === 0) return agents || []
  const finIso = finishedAt || new Date().toISOString()
  return agents.map(a => {
    if (!a || a.status !== 'started') return a
    const dur = a.duration_ms != null
      ? a.duration_ms
      : (a.startedAt ? Math.max(0, Date.parse(finIso) - Date.parse(a.startedAt)) : null)
    return {
      ...a,
      status: finalStatus === 'error' ? 'error' : 'interrupted',
      completedAt: a.completedAt || finIso,
      duration_ms: dur,
    }
  })
}

class JobRunner extends EventEmitter {
  constructor({ bridgeClient, jobStore, settingsStore, presetsFile = null, dataDir = null, skillSearchDirs = null, tokenStats = null, nativeRouting = null }) {
    super()
    this.bridgeClient = bridgeClient
    this.jobStore = jobStore
    this.settingsStore = settingsStore
    this.presetsFile = presetsFile
    this.skillSearchDirs = skillSearchDirs
    this.dataDir = dataDir
    this.tokenStats = tokenStats
    this.nativeRouting = nativeRouting
    this.mediaCacheFile = dataDir ? path.join(dataDir, 'media-cache.json') : null
    this.activeControllers = new Map()
    this.preparingCount = 0
    this.activeUpstreamStreams = 0
    this.upstreamQueue = []
  }

  _maxUpstreamStreams(maxConcurrency = 2) {
    return Math.max(2, Math.min(4, Number(maxConcurrency || 2) * 2))
  }

  _drainUpstreamQueue() {
    const maxStreams = this._maxUpstreamStreams(this.settingsStore.get().max_concurrency)
    while (this.activeUpstreamStreams < maxStreams && this.upstreamQueue.length > 0) {
      const next = this.upstreamQueue.shift()
      if (next.aborted) continue
      next.cleanup()
      this.activeUpstreamStreams++
      next.resolve()
    }
  }

  async _runWithUpstreamSlot(fn, signal) {
    if (signal?.aborted) {
      const err = new Error('Job cancelled')
      err.code = 'ABORT_ERR'
      throw err
    }
    const maxStreams = this._maxUpstreamStreams(this.settingsStore.get().max_concurrency)
    if (this.activeUpstreamStreams < maxStreams) {
      this.activeUpstreamStreams++
    } else {
      await new Promise((resolve, reject) => {
        const entry = {
          aborted: false,
          resolve,
          cleanup: () => {
            if (signal) signal.removeEventListener('abort', onAbort)
          },
        }
        const onAbort = () => {
          entry.aborted = true
          const idx = this.upstreamQueue.indexOf(entry)
          if (idx !== -1) this.upstreamQueue.splice(idx, 1)
          const err = new Error('Job cancelled')
          err.code = 'ABORT_ERR'
          reject(err)
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true })
        this.upstreamQueue.push(entry)
      })
    }

    try {
      return await fn()
    } finally {
      this.activeUpstreamStreams = Math.max(0, this.activeUpstreamStreams - 1)
      this._drainUpstreamQueue()
    }
  }

  async _validateAndNormalizeInput(rawArgs = {}, { source = 'mcp' } = {}) {
    const settings = this.settingsStore.get()
    const usePanelOverride = source === 'mcp' && Boolean(settings.panel_override)

    const prompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt : ''
    if (!prompt.trim() || prompt.length > 32000) {
      throw new Error('prompt must be a non-empty string of 1–32000 characters')
    }

    const inlineFiles = Array.isArray(rawArgs.files) ? rawArgs.files : []
    for (const f of inlineFiles) {
      if (!f || typeof f.name !== 'string' || !f.name.trim() || typeof f.content !== 'string') {
        throw new Error('each file must have non-empty string name and string content')
      }
    }

    const editablePaths = Array.isArray(rawArgs.editable_paths) ? rawArgs.editable_paths : []
    const editableDirs = Array.isArray(rawArgs.editable_dirs) ? rawArgs.editable_dirs : []
    const readonlyPaths = Array.isArray(rawArgs.readonly_paths) ? rawArgs.readonly_paths : []
    const readonlyGlobs = Array.isArray(rawArgs.readonly_globs) ? rawArgs.readonly_globs : []
    const mediaPaths = Array.isArray(rawArgs.media_paths) ? rawArgs.media_paths : []
    const imagePaths = Array.isArray(rawArgs.image_paths) ? rawArgs.image_paths : []
    const commandOutputs = Array.isArray(rawArgs.command_outputs) ? rawArgs.command_outputs : []
    const requestedSkills = Array.isArray(rawArgs.skills) ? rawArgs.skills : []

    const packed = await packWorkspaceContext({
      workspaceRoot: rawArgs.workspace_root,
      prompt,
      skills: requestedSkills,
      skillSearchDirs: this.skillSearchDirs,
      editablePaths,
      editableDirs,
      editableFromGit: Boolean(rawArgs.editable_from_git),
      readonlyPaths,
      readonlyGlobs,
      inlineFiles,
      includeGitDiff: Boolean(rawArgs.include_git_diff),
      includeRepoMap: Boolean(rawArgs.include_repo_map),
      mediaPaths,
      imagePaths,
      commandOutputs,
      mediaCacheFile: this.mediaCacheFile,
    })

    const files = packed.files
    const hasEditableFiles = packed.editableSlotNames.length > 0 || (packed.editableDirPrefixes?.length || 0) > 0
    if (files.length > 20) {
      throw new Error('files cannot exceed 20 items')
    }
    const totalBytes = files.reduce((acc, f) => acc + Buffer.byteLength(f.content), 0)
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
    if (!Number.isInteger(count) || count < 0 || count > 6) {
      throw new Error('count must be an integer between 0 and 6')
    }

    // Mode: panel default is workspace_write (Diff) — safe fallback to readonly when no editable files are attached
    let mode
    if (usePanelOverride && settings.default_mode !== 'auto') {
      mode = settings.default_mode === 'workspace_write' && !hasEditableFiles
        ? 'readonly'
        : settings.default_mode
    } else if (settings.default_mode === 'auto') {
      const scopeHintFiles = files.length > 0 ? files : [{ name: '__editable_dir__', content: '' }]
      mode = hasEditableFiles ? inferTaskMode(prompt, scopeHintFiles, rawArgs.mode) : 'readonly'
    } else {
      const candidate = rawArgs.mode !== undefined ? rawArgs.mode : settings.default_mode
      mode = candidate === 'workspace_write' && !hasEditableFiles ? 'readonly' : candidate
    }
    if (!VALID_MODES.includes(mode)) {
      throw new Error(`mode must be one of: ${VALID_MODES.join(', ')}`)
    }
    if (mode === 'workspace_write' && !hasEditableFiles) {
      throw new Error('workspace_write mode requires at least one editable file snapshot')
    }

    const model = usePanelOverride
      ? settings.default_model
      : (rawArgs.model !== undefined ? String(rawArgs.model).trim() : settings.default_model)
    if (!/^gpt-\d[\w.-]*$/.test(model)) {
      throw new Error('model must be a valid GPT text model id (e.g. gpt-6.3-astra)')
    }

    let requestedEffort
    if (usePanelOverride && settings.default_effort !== 'auto') {
      requestedEffort = settings.default_effort
    } else if (rawArgs.effort !== undefined && rawArgs.effort !== '' && rawArgs.effort !== 'auto') {
      requestedEffort = rawArgs.effort
    } else if (settings.default_effort && settings.default_effort !== 'auto') {
      requestedEffort = settings.default_effort
    } else {
      requestedEffort = inferTaskEffort(prompt, files)
    }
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

    let parentJob = null
    let quarantinedRecapAnchor = null
    if (followup !== undefined) {
      if (!followup.startsWith('dot_')) {
        throw new Error('followup must be a dot_<uuid> chain id returned by a previous job')
      }
      const advanced = advanceStaleFollowup(followup, allJobs)
      if (advanced.advancedFrom) {
        followup = advanced.followup
        matchedSessionReason = 'advanced_chain'
      }
      parentJob = findJobByFollowup(followup, allJobs)
    } else if (!forceNewSession && settings.auto_match_session) {
      const matched = findMatchingConversation({
        prompt,
        files,
        sourcePaths: packed.sourcePaths,
        workspaceRoot: packed.workspaceRoot,
        model,
        session,
        jobs: allJobs,
      })
      if (matched) {
        if (matched.quarantinedJobId) {
          followup = undefined
          quarantinedRecapAnchor = `job:${matched.quarantinedJobId}`
          parentJob = matched.job || null
          matchedSessionReason = 'quarantined_clean_recap'
        } else {
          followup = matched.followup
          parentJob = matched.job || findJobByFollowup(followup, allJobs)
          matchedSessionReason = matched.reason
        }
      }
    }
    const isCalpicoNative = Boolean(this.bridgeClient?.isCalpicoNative)
    let parentRoleFollowups = (!quarantinedRecapAnchor && parentJob?.result?.role_followups) || null
    let parentSentHashes = null

    // Single-room continuity guard for Calpico Native Room:
    // Each Dot DM room only holds ONE active main subagent slot ("当前主子代理").
    // If another project/task ran in the same room AFTER `parentJob`, Dot's active main subagent
    // now belongs to that other task — sending bare `!` would cross-talk into the wrong project AND lose deduped files!
    let calpicoNewSession = Boolean(forceNewSession)
    if (isCalpicoNative) {
      if (!parentJob || forceNewSession || quarantinedRecapAnchor) {
        calpicoNewSession = true
      } else {
        const roomToken = parentJob.result?.followup || null
        const latestInSameRoom = allJobs
          .filter(j => {
            if (!j || j.status !== 'done') return false
            if ((j.args?.count ?? 1) < 1) return false // count=0 direct chat does not overwrite active main subagent
            if (roomToken && j.result?.followup) return j.result.followup === roomToken
            return Boolean(j.result?.dot_header && j.result.dot_header !== 'direct')
          })
          .sort((a, b) => (Date.parse(b.finishedAt || b.createdAt || '') || 0) - (Date.parse(a.finishedAt || a.createdAt || '') || 0))[0]

        if (latestInSameRoom && latestInSameRoom.id !== parentJob.id) {
          // Another task overwrote the room's single main subagent slot: force `!n` + full files + local history recap!
          followup = undefined
          quarantinedRecapAnchor = `job:${parentJob.id}`
          parentRoleFollowups = null
          matchedSessionReason = 'room_interleaved_clean_recap'
          calpicoNewSession = true
        } else {
          calpicoNewSession = false
        }
      }
    }

    if (!quarantinedRecapAnchor && parentJob) {
      if (parentJob.sentFileHashes && typeof parentJob.sentFileHashes === 'object') {
        parentSentHashes = parentJob.sentFileHashes
      } else if (parentJob.localFileMap && typeof parentJob.localFileMap === 'object') {
        parentSentHashes = Object.fromEntries(
          Object.entries(parentJob.localFileMap)
            .filter(([, v]) => v?.sha256)
            .map(([k, v]) => [k, v.sha256]),
        )
      }
    }

    // Preset resolution (when caller or panel selects a preset and explicit subagents[] aren't passed)
    const explicitSubagents = Array.isArray(rawArgs.subagents) && rawArgs.subagents.length > 0
      ? rawArgs.subagents
      : parseInlineSubagents(prompt)

    const requestedPreset = rawArgs.preset !== undefined && rawArgs.preset !== ''
      ? String(rawArgs.preset).trim()
      : (settings.default_preset || 'auto')

    const resolvedPreset = !explicitSubagents
      ? resolvePreset(requestedPreset, {
          prompt,
          mainEffort: appliedEffort,
          maxEffort: settings.max_effort,
          model,
          defaultMode: mode,
          hasFiles: files.length > 0,
          hasEditableFiles,
          hasMedia: mediaPaths.length > 0,
          presetsFile: this.presetsFile,
        })
      : null

    let strategy = rawArgs.strategy !== undefined ? String(rawArgs.strategy).trim() : 'auto'
    if (!VALID_STRATEGIES.includes(strategy)) {
      throw new Error(`strategy must be one of: ${VALID_STRATEGIES.join(', ')}`)
    }
    if (resolvedPreset && strategy === 'auto') {
      strategy = resolvedPreset.strategy
    }

    const rawSubagents = explicitSubagents || resolvedPreset?.subagents || null
    const subagents = normalizeSubagents(rawSubagents, {
      defaultEffort: appliedEffort,
      maxEffort: settings.max_effort,
      defaultModel: model,
      defaultMode: mode,
      hasFiles: hasEditableFiles,
    })

    // When panel_override is active and panel strategy is 'auto', coalesce caller's homogeneous
    // strategy='parallel' into 'auto' (single-call cloud role packing) to avoid double-coordinator slowdowns & quota burn
    const hasHeterogeneousSubagents = Array.isArray(subagents) &&
      new Set(subagents.map(s => `${s.effort}|${s.model}|${s.mode}`)).size > 1
    if (usePanelOverride && settings.default_strategy === 'auto' && strategy === 'parallel' && !hasHeterogeneousSubagents) {
      strategy = 'auto'
    }

    const orchDecision = shouldUseLocalOrchestrator({
      strategy,
      subagents,
      defaultStrategy: settings.default_strategy,
      hasParentRoleFollowups: Boolean(parentRoleFollowups && subagents && subagents.some(s => parentRoleFollowups[s.slug] || parentRoleFollowups[s.role])),
    })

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
        effortClamped,
        model,
        mode,
      }))
    }

    const effectiveCount = finalSubagents ? finalSubagents.length : count
    const synthReq = rawArgs.synthesis_effort || settings.synthesis_effort || 'none'
    const wantsCloudSynth = rawArgs.synthesize !== undefined
      ? Boolean(rawArgs.synthesize)
      : (synthReq !== 'none' && (resolvedPreset ? resolvedPreset.synthesize : orchDecision.mode === 'parallel'))
    const effectiveSynthBase = synthReq !== 'none' && VALID_EFFORTS.includes(synthReq) ? synthReq : 'low'
    const synthesisEffort = clampEffortToCap(effectiveSynthBase, settings.max_effort).applied
    const synthesize = wantsCloudSynth

    // Default include_full_content to false when localFileMap exists so host saves context tokens (uses dot_apply instead)
    const includeFullContent = rawArgs.include_full_content !== undefined
      ? Boolean(rawArgs.include_full_content)
      : !packed.localFileMap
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
      presetApplied: resolvedPreset ? resolvedPreset.name : null,
      strategy: orchDecision.mode,
      useLocalOrchestrator: orchDecision.useLocal,
      subagents: finalSubagents,
      synthesize,
      synthesisEffort,
      session,
      forceNewSession,
      calpicoNewSession,
      matchedSessionReason,
      workspaceRoot: packed.workspaceRoot,
      localFileMap: packed.localFileMap,
      sentFileHashes: packed.sentFileHashes,
      parentSentHashes,
      editableSlotNames: packed.editableSlotNames,
      editableDirPrefixes: packed.editableDirPrefixes || [],
      imageItems: packed.imageItems || [],
      readonlySlotNames: packed.readonlySlotNames,
      sourcePaths: packed.sourcePaths,
      skillNotice: packed.skillNotice || '',
      packingReport: packed.packingReport,
      files,
      followup,
      quarantinedRecapAnchor,
      parentRoleFollowups,
      includeFullContent,
      structuredReplies,
      settings,
    }
  }

  async submit(rawArgs, { source = 'mcp' } = {}) {
    // Idempotency guard: prevent duplicate spawns when caller retries with the same request_id
    const requestId = typeof rawArgs?.request_id === 'string' && rawArgs.request_id.trim()
      ? rawArgs.request_id.trim().slice(0, 120)
      : null
    if (requestId) {
      const existing = Object.values(this.jobStore.jobs || {}).find(j => j?.args?.requestId === requestId)
      if (existing) {
        return this.jobStore.get(existing.id) || existing
      }
    }

    // Channel check runs BEFORE packing and before any bridge dispatch: an unusable
    // cloud channel must never cost a subagent spawn or a retry.
    if (this.nativeRouting?.enabled) {
      await preflightCloudChannel({
        probe: this.nativeRouting.probe || (typeof this.bridgeClient?.checkHealth === 'function' ? () => this.bridgeClient.checkHealth() : null),
      })
    }
    // Pre-reserve concurrency slot BEFORE async packing / ffmpeg probes (prevents TOCTOU race)
    const preSettings = this.settingsStore.get()
    const inFlightBefore = this.jobStore.countRunning() + this.preparingCount
    if (inFlightBefore >= preSettings.max_concurrency) {
      const ids = this.jobStore.getRunningIds()
      const err = new Error(
        `Concurrency limit reached (${inFlightBefore}/${preSettings.max_concurrency} running). Active jobs: ${ids.join(', ')}. Wait or call dot_cancel first.`
      )
      err.code = 'CONCURRENCY_LIMIT'
      err.activeJobIds = ids
      throw err
    }

    this.preparingCount++
    let norm
    let job
    try {
      norm = await this._validateAndNormalizeInput(rawArgs, { source })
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
      job = this.jobStore.create({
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
          presetApplied: norm.presetApplied,
          strategy: norm.strategy,
          subagentsMeta: norm.subagents ? norm.subagents.map(s => ({ role: s.role, effort: s.effort, mode: s.mode })) : null,
          mode: norm.mode,
          requestId,
          session: norm.session,
          matchedSessionReason: norm.matchedSessionReason,
          followup: norm.followup || null,
          include_full_content: norm.includeFullContent,
          sourcePaths: norm.sourcePaths,
          files: norm.files,
        },
        workspaceRoot: norm.workspaceRoot,
        localFileMap: norm.localFileMap,
        sentFileHashes: norm.parentSentHashes
          ? { ...norm.parentSentHashes, ...(norm.sentFileHashes || {}) }
          : norm.sentFileHashes,
        packingReport: norm.packingReport,
        applied: null,
        progress: [],
        agents: [],
        result: null,
        error: null,
      })
    } finally {
      this.preparingCount = Math.max(0, this.preparingCount - 1)
    }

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
          overallPrompt: (() => {
            const pfx = [
              norm.skillNotice ? `${norm.skillNotice}\n` : '',
              norm.quarantinedRecapAnchor
                ? buildLocalHistoryRecap(norm.quarantinedRecapAnchor, Object.values(this.jobStore.jobs || {}))
                : '',
            ].join('')
            return pfx ? `${pfx}${norm.prompt}`.slice(0, 32000) : norm.prompt
          })(),
          subagents: norm.subagents,
          files: norm.files,
          editableSlotNames: norm.editableSlotNames,
          readonlySlotNames: norm.readonlySlotNames,
          currentFileHashes: norm.sentFileHashes,
          parentSentHashes: norm.parentSentHashes,
          followup: norm.followup,
          parentRoleFollowups: norm.parentRoleFollowups,
          synthesize: norm.synthesize,
          synthesisEffort: norm.synthesisEffort,
          model: norm.model,
          signal: controller.signal,
          jobTimeoutMs: norm.settings.job_timeout_ms,
          idleTimeoutMs: norm.settings.idle_timeout_ms,
          antiDowngradeRetry: Boolean(norm.settings.anti_downgrade_retry),
          runWithStreamSlot: (fn, sig) => this._runWithUpstreamSlot(fn, sig),
          getHistoryRecap: (fu, roleSlug) => buildLocalHistoryRecap(fu, Object.values(this.jobStore.jobs || {}), { roleSlug }),
          onFollowupRecovered: hadRecap => {
            const job = this.jobStore.get(jobId)
            if (job && job.args) {
              job.args.matchedSessionReason = hadRecap ? 'recovered_local_recap' : 'fresh_after_expired_followup'
              this.jobStore.scheduleSave()
            }
          },
          onAgent: agent => {
            const job = this.jobStore.get(jobId)
            if (!job || job.status !== 'running') return
            job.lastEventAt = new Date().toISOString()
            agentMap.set(agent.id, agent)
            job.agents = [...agentMap.values()]
            this.jobStore.scheduleSave()
            this._emit('job_agent', { job_id: jobId, agent, agents: job.agents })
          },
          onProgress: text => {
            const job = this.jobStore.get(jobId)
            if (!job || job.status !== 'running') return
            const ts = new Date().toISOString()
            job.lastEventAt = ts
            job.progress = [...(job.progress || []), { ts, text }].slice(-40)
            this.jobStore.scheduleSave()
            this._emit('job_progress', { job_id: jobId, ts, text })
          },
        })

        const currentJob = this.jobStore.get(jobId)
        const nextArgs = currentJob?.args
          ? {
              ...currentJob.args,
              roleFollowupsUsed: orchestrated.role_followups_used || null,
            }
          : undefined
        const nextPacking = (currentJob?.packingReport && orchestrated.delta_saved_bytes > 0)
          ? {
              ...currentJob.packingReport,
              delta_deduped_count: (orchestrated.delta_deduped_files || []).length,
              delta_saved_kb: Math.round((orchestrated.delta_saved_bytes / 1024) * 10) / 10,
            }
          : currentJob?.packingReport
        const updated = this.jobStore.update(jobId, {
          status: 'done',
          ...(nextArgs ? { args: nextArgs } : {}),
          ...(nextPacking ? { packingReport: nextPacking } : {}),
          agents: orchestrated.agents,
          result: orchestrated,
          lastEventAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        })
        if (updated) {
          this.tokenStats?.recordCompletedJob?.(updated)
          this._emit('job_done', this.formatJob(updated))
        }
      } catch (err) {
        const current = this.jobStore.get(jobId)
        if (!current) return
        const finAt = current.finishedAt || new Date().toISOString()
        const partial = err?.partialResult || current.result || null
        if (current.status === 'cancelled' || err?.code === 'ABORT_ERR') {
          const updated = this.jobStore.update(jobId, {
            status: 'cancelled',
            agents: finalizeStrandedAgents(current.agents, 'cancelled', finAt),
            ...(partial ? { result: partial } : {}),
            error: current.error || 'cancelled by user',
            finishedAt: finAt,
          })
          if (updated) this._emit('job_cancelled', this.formatJob(updated))
        } else {
          const updated = this.jobStore.update(jobId, {
            status: 'error',
            agents: finalizeStrandedAgents(current.agents, 'error', finAt),
            ...(partial ? { result: partial } : {}),
            error: err?.message || String(err),
            error_code: classifyNativeError(err).code || null,
            finishedAt: finAt,
          })
          if (updated) this._emit('job_error', this.formatJob(updated))
        }
      } finally {
        this.activeControllers.delete(jobId)
      }
      return
    }

    // Branch B: Standard single-session cloud delegation (or pure verbatim Dot gateway in Calpico Native Room)
    const isCalpicoNative = Boolean(this.bridgeClient?.isCalpicoNative)
    const rolePackedPrompt = (norm.subagents && norm.subagents.length > 0)
      ? buildCloudRolePackPrompt(norm.prompt, norm.subagents, { verbatimGateway: isCalpicoNative })
      : norm.prompt
    const quarantinePrefix = norm.quarantinedRecapAnchor
      ? buildLocalHistoryRecap(norm.quarantinedRecapAnchor, Object.values(this.jobStore.jobs || {}))
      : ''
    const skillPrefix = norm.skillNotice ? `${norm.skillNotice}\n` : ''
    const baseBranchBPrompt = (skillPrefix || quarantinePrefix)
      ? `${skillPrefix}${quarantinePrefix}${rolePackedPrompt}`.slice(0, 32000)
      : rolePackedPrompt
    const scopeNotice = norm.mode === 'workspace_write'
      ? buildWriteScopeNotice(norm.editableSlotNames, norm.readonlySlotNames)
      : ''
    const scopedPrompt = scopeNotice
      ? `${baseBranchBPrompt}\n${scopeNotice}`.slice(0, 32000)
      : baseBranchBPrompt
    // In Calpico Native Room, Dot is a pure verbatim gateway that already outputs `### 子代理 1..N` (Mode B)
    // or `---\n<main>` (Mode A); never inject coordinator-only `### [Subagent: ...]` hints into verbatim subagent input!
    const shouldDecoratePrompt = isCalpicoNative ? false : norm.structuredReplies
    const fullThreadPrompt = decoratePromptForSubagentReplies(scopedPrompt, {
      enabled: shouldDecoratePrompt,
      count: norm.count,
    })

    const delta = (norm.followup && norm.parentSentHashes)
      ? buildDeltaReadonlyPayload({
          fullFiles: norm.files,
          editableSlotNames: norm.editableSlotNames,
          currentFileHashes: norm.sentFileHashes,
          parentSentHashes: norm.parentSentHashes,
        })
      : { files: norm.files, dedupedNames: [], savedBytes: 0, cacheNotice: '' }

    const bridgePrompt = delta.dedupedNames.length > 0
      ? decoratePromptForSubagentReplies(`${scopedPrompt}\n${delta.cacheNotice}`.slice(0, 32000), {
          enabled: shouldDecoratePrompt,
          count: norm.count,
        })
      : fullThreadPrompt

    const bridgePayload = {
      prompt: bridgePrompt,
      count: norm.count,
      model: norm.model,
      effort: norm.appliedEffort,
      mode: norm.mode,
      files: delta.files,
      fullFiles: norm.files,
      images: norm.imageItems,
      editableNames: norm.editableSlotNames,
      editableDirPrefixes: norm.editableDirPrefixes,
      artifactsDir: this.dataDir ? path.join(this.dataDir, 'artifacts', jobId) : null,
      autoFailoverAccount: norm.settings.auto_failover_account !== false,
      autoShardRooms: norm.settings.auto_shard_rooms !== false,
      newSession: isCalpicoNative ? Boolean(norm.calpicoNewSession) : Boolean(norm.forceNewSession),
    }
    if (norm.followup) bridgePayload.followup = norm.followup
    let usedFullFallbackFiles = false

    const branchBTimeouts = effectiveTimeoutsForEffort(norm.appliedEffort, {
      jobTimeoutMs: norm.settings.job_timeout_ms,
      idleTimeoutMs: norm.settings.idle_timeout_ms,
    })

    const streamOpts = {
      signal: controller.signal,
      jobTimeoutMs: branchBTimeouts.jobTimeoutMs,
      idleTimeoutMs: branchBTimeouts.idleTimeoutMs,
      onEvent: ev => {
        const job = this.jobStore.get(jobId)
        if (!job || job.status !== 'running') return
        const ts = new Date().toISOString()
        job.lastEventAt = ts

        if (ev.type === 'progress' && ev.text) {
          job.progress = [...(job.progress || []), { ts, text: ev.text }].slice(-30)
          this.jobStore.scheduleSave()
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
          this.jobStore.scheduleSave()
          this._emit('job_agent', { job_id: jobId, agent: merged, agents: job.agents })
        }
      },
    }

    try {
      let rawResult
      try {
        rawResult = await this._runWithUpstreamSlot(
          () => this.bridgeClient.delegateStream(bridgePayload, streamOpts),
          controller.signal,
        )
      } catch (firstErr) {
        // Seamless recovery when upstream bridge rejects an expired/consumed followup chain
        if (bridgePayload.followup && isRetriableFailure(firstErr) && /上次任务不可用/.test(firstErr?.message || '')) {
          usedFullFallbackFiles = true
          const recap = buildLocalHistoryRecap(bridgePayload.followup, Object.values(this.jobStore.jobs || {}))
          const recoveredPrompt = recap
            ? `${recap}${fullThreadPrompt}`.slice(0, 32000)
            : fullThreadPrompt
          const retryPayload = { ...bridgePayload, prompt: recoveredPrompt, files: norm.files }
          delete retryPayload.followup
          const job = this.jobStore.get(jobId)
          if (job) {
            job.args.matchedSessionReason = recap ? 'recovered_local_recap' : 'fresh_after_expired_followup'
            this.jobStore.scheduleSave()
          }
          rawResult = await this._runWithUpstreamSlot(
            () => this.bridgeClient.delegateStream(retryPayload, streamOpts),
            controller.signal,
          )
        } else {
          throw firstErr
        }
      }

      let dg = detectModelDowngrade(norm.model, rawResult)
      let modelDowngrade = null
      if (dg.downgraded && norm.settings.anti_downgrade_retry) {
        const firstDownModel = dg.toModel
        const ts = new Date().toISOString()
        const warnText = `检测到上游模型降级 (${norm.model} -> ${firstDownModel})，正在切断旧链开启干净会话重试…`
        const curJob = this.jobStore.get(jobId)
        if (curJob) {
          curJob.progress = [...(curJob.progress || []), { ts, text: warnText }].slice(-30)
          this.jobStore.scheduleSave()
          this._emit('job_progress', { job_id: jobId, ts, text: warnText })
        }
        agentMap.clear()
        const recap = bridgePayload.followup
          ? buildLocalHistoryRecap(bridgePayload.followup, Object.values(this.jobStore.jobs || {}))
          : ''
        usedFullFallbackFiles = true
        const cleanPrompt = recap ? `${recap}${fullThreadPrompt}`.slice(0, 32000) : fullThreadPrompt
        const cleanPayload = { ...bridgePayload, prompt: cleanPrompt, files: norm.files }
        delete cleanPayload.followup
        rawResult = await this._runWithUpstreamSlot(
          () => this.bridgeClient.delegateStream(cleanPayload, streamOpts),
          controller.signal,
        )
        dg = detectModelDowngrade(norm.model, rawResult)
        if (!dg.downgraded) {
          modelDowngrade = {
            downgraded: false,
            recovered: true,
            retried: true,
            requested_model: norm.model,
            recovered_from: firstDownModel,
          }
        }
      }

      if (dg.downgraded) {
        modelDowngrade = {
          downgraded: true,
          quarantined: true,
          retried: Boolean(norm.settings.anti_downgrade_retry),
          requested_model: norm.model,
          to_model: dg.toModel,
          effective_models: dg.effectiveModels,
        }
      }

      // Merge final upstream agents with our tracked timing metadata
      const finalAgents = Array.isArray(rawResult.agents) && rawResult.agents.length > 0
        ? rawResult.agents.map(a => {
            const tracked = agentMap.get(a.id) || {}
            const agModel = a.model || tracked.model || rawResult.model || norm.model
            return {
              id: a.id || tracked.id || '',
              path: a.path || tracked.path || '',
              status: a.status || tracked.status || 'completed',
              model: agModel,
              requested_model: norm.model,
              downgraded: agModel.toLowerCase() !== norm.model.toLowerCase() && agModel.toLowerCase().includes('luna'),
              effort: a.effort || tracked.effort || norm.appliedEffort,
              startedAt: tracked.startedAt || null,
              completedAt: tracked.completedAt || new Date().toISOString(),
              duration_ms: tracked.duration_ms ?? null,
            }
          })
        : [...agentMap.values()]

      const dynamicEditableSlots = [...norm.editableSlotNames]
      let nextLocalFileMap = norm.localFileMap ? { ...norm.localFileMap } : null
      if (
        norm.mode === 'workspace_write' &&
        norm.workspaceRoot &&
        Array.isArray(norm.editableDirPrefixes) &&
        norm.editableDirPrefixes.length > 0 &&
        Array.isArray(rawResult.changes)
      ) {
        const realRoot = resolveWorkspaceRoot(norm.workspaceRoot)
        nextLocalFileMap = nextLocalFileMap || {}
        for (const ch of rawResult.changes) {
          if (!ch || typeof ch.name !== 'string' || !ch.name.trim()) continue
          if (nextLocalFileMap[ch.name]) continue
          const cleanRel = ch.name.trim().replace(/\\/g, '/').replace(/^\.\//, '')
          if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) continue
          const matchesAuthorizedDir = norm.editableDirPrefixes.some(dir => {
            const d = String(dir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
            return d === '' ? true : cleanRel.startsWith(`${d}/`)
          })
          if (!matchesAuthorizedDir) continue
          try {
            const checked = resolveInsideWorkspace(realRoot, cleanRel, { allowMissing: true })
            // Dynamic directory authorization only permits creating NEW files (existing files must have been snapshotted!)
            if (fs.existsSync(checked.absPath)) continue
            nextLocalFileMap[ch.name] = {
              absPath: checked.absPath,
              relPath: checked.relPath,
              sha256: sha256(''),
              editable: true,
              dynamicNew: true,
            }
            if (!dynamicEditableSlots.includes(ch.name)) {
              dynamicEditableSlots.push(ch.name)
            }
          } catch {}
        }
      }

      const filteredChanges = norm.mode === 'workspace_write'
        ? filterEditableChanges(rawResult.changes || [], dynamicEditableSlots, norm.readonlySlotNames)
        : { kept: [], ignoredReadonly: [] }
      const diffs = norm.mode === 'workspace_write'
        ? buildDiffsForChanges(norm.files, filteredChanges.kept)
        : []

      const parsedReplies = Array.isArray(rawResult.subagent_replies) && rawResult.subagent_replies.length > 0
        ? {
            subagent_replies: rawResult.subagent_replies,
            consolidated_summary: rawResult.consolidated_summary || rawResult.summary || '',
          }
        : parseSubagentReplies(rawResult.summary || '', finalAgents)

      const enrichedResult = {
        summary: rawResult.summary || '',
        consolidated_summary: parsedReplies.consolidated_summary,
        subagent_replies: parsedReplies.subagent_replies,
        ...(rawResult.dot_header ? { dot_header: rawResult.dot_header } : {}),
        ...(rawResult.session_mode ? { session_mode: rawResult.session_mode } : {}),
        ...(Array.isArray(rawResult.artifacts) && rawResult.artifacts.length > 0 ? { artifacts: rawResult.artifacts } : {}),
        ...(Array.isArray(rawResult.patch_warnings) && rawResult.patch_warnings.length > 0 ? { patch_warnings: rawResult.patch_warnings } : {}),
        changes: filteredChanges.kept,
        ignored_readonly_changes: filteredChanges.ignoredReadonly.length ? filteredChanges.ignoredReadonly : undefined,
        diffs,
        // Quarantine poisoned threadId if upstream downgraded to 5.6-luna
        followup: modelDowngrade?.quarantined ? null : (rawResult.followup || null),
        model_downgrade: modelDowngrade,
        agents: finalAgents,
        model: modelDowngrade?.downgraded ? modelDowngrade.to_model : (rawResult.model || norm.model),
        requestedEffort: rawResult.requestedEffort || norm.appliedEffort,
      }

      const curJobForPack = this.jobStore.get(jobId)
      const finalPackingReport = (!usedFullFallbackFiles && delta.savedBytes > 0 && curJobForPack?.packingReport)
        ? {
            ...curJobForPack.packingReport,
            delta_deduped_count: delta.dedupedNames.length,
            delta_saved_kb: Math.round((delta.savedBytes / 1024) * 10) / 10,
          }
        : curJobForPack?.packingReport

      const updated = this.jobStore.update(jobId, {
        status: 'done',
        ...(nextLocalFileMap ? { localFileMap: nextLocalFileMap } : {}),
        ...(finalPackingReport ? { packingReport: finalPackingReport } : {}),
        ...(usedFullFallbackFiles ? { sentFileHashes: norm.sentFileHashes } : {}),
        agents: finalAgents,
        result: enrichedResult,
        lastEventAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      })
      if (updated) {
        this.tokenStats?.recordCompletedJob?.(updated)
        this._emit('job_done', this.formatJob(updated))
      }
    } catch (err) {
      const current = this.jobStore.get(jobId)
      if (!current) return
      const finAt = current.finishedAt || new Date().toISOString()
      // Respect explicit cancel status
      if (current.status === 'cancelled' || err?.code === 'ABORT_ERR') {
        const updated = this.jobStore.update(jobId, {
          status: 'cancelled',
          agents: finalizeStrandedAgents(current.agents, 'cancelled', finAt),
          error: current.error || 'cancelled by user',
          finishedAt: finAt,
        })
        if (updated) this._emit('job_cancelled', this.formatJob(updated))
      } else {
        const updated = this.jobStore.update(jobId, {
          status: 'error',
          agents: finalizeStrandedAgents(current.agents, 'error', finAt),
          error: err?.message || String(err),
          error_code: classifyNativeError(err).code || null,
          finishedAt: finAt,
        })
        if (updated) this._emit('job_error', this.formatJob(updated))
      }
    } finally {
      this.activeControllers.delete(jobId)
    }
  }

  waitForJob(jobId, waitSeconds = 0) {
    const clampedSec = Math.min(180, Math.max(0, Number(waitSeconds) || 0))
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

  _backupFilePath(jobId) {
    return path.join(this.jobStore.changesDir, `${jobId}.backup.json`)
  }

  // Authorized-root gate shared by apply/revert. First write adopts the job's
  // workspace root; afterwards the persisted set is authoritative.
  _authorizedRoots(realRoot) {
    const state = resolveEffectiveAllowedRoots(realRoot, this.settingsStore)
    assertAuthorizedWorkspaceRoot(realRoot, state.allowedRoots)
    return state.allowedRoots
  }

  applyJob(jobId, { files: filterNames = null, dryRun = false, force = false } = {}) {
    const job = this.jobStore.get(jobId)
    if (!job) throw new Error(`Unknown job_id: ${jobId}`)
    if (job.status !== 'done') throw new Error(`Job ${jobId} is not done (status=${job.status})`)
    const allChanges = Array.isArray(job.result?.changes) ? job.result.changes : []
    if (allChanges.length === 0) {
      return { ok: true, dry_run: dryRun, applied: [], message: 'Job has no file changes to apply.' }
    }
    if (!job.workspaceRoot || !job.localFileMap) {
      throw new Error(`Job ${jobId} has no local workspace_root / editable_paths mapping. Submit with workspace_root + editable_paths to use dot_apply.`)
    }

    const realRoot = resolveWorkspaceRoot(job.workspaceRoot)
    const allowedRoots = this._authorizedRoots(realRoot)
    const wantedSet = Array.isArray(filterNames) && filterNames.length > 0 ? new Set(filterNames) : null
    const selectedChanges = wantedSet
      ? allChanges.filter(ch => wantedSet.has(ch.name) || wantedSet.has(job.localFileMap[ch.name]?.relPath))
      : allChanges

    if (selectedChanges.length === 0) {
      throw new Error('None of the requested files matched the job changes')
    }

    const plan = []
    const conflicts = []

    for (const ch of selectedChanges) {
      const entry = job.localFileMap[ch.name]
      if (!entry || !entry.absPath) {
        throw new Error(`File "${ch.name}" is not in this job's local file map`)
      }
      if (!entry.editable) {
        throw new Error(`Refusing to modify read-only file: ${entry.relPath || ch.name}`)
      }
      // Re-validate containment against symlink swaps or traversal
      const checked = resolveInsideWorkspace(realRoot, entry.absPath, { allowMissing: true })
      assertAuthorizedTarget(realRoot, checked.absPath, allowedRoots)
      const existedOnDisk = fs.existsSync(checked.absPath)
      const currentDisk = existedOnDisk ? fs.readFileSync(checked.absPath, 'utf8') : null
      if (!force && existedOnDisk) {
        if (sha256(currentDisk) !== entry.sha256) {
          conflicts.push(checked.relPath)
        }
      }
      plan.push({
        name: ch.name,
        absPath: checked.absPath,
        relPath: checked.relPath,
        existedBefore: existedOnDisk,
        previousContent: currentDisk,
        content: ch.content,
        bytes: Buffer.byteLength(ch.content, 'utf8'),
      })
    }

    if (conflicts.length > 0) {
      const err = new Error(`Local files changed since job submission (pass force=true to overwrite): ${conflicts.join(', ')}`)
      err.code = 'CONFLICT'
      err.conflicts = conflicts
      throw err
    }

    const backupFile = this._backupFilePath(jobId)
    let existingBackups = {}
    if (!dryRun && job.applied?.can_revert && fs.existsSync(backupFile)) {
      try {
        existingBackups = JSON.parse(fs.readFileSync(backupFile, 'utf8'))?.files || {}
      } catch {}
    }

    const backupMap = { ...existingBackups }
    const appliedList = []
    for (const item of plan) {
      if (!dryRun) {
        // Preserve original pre-first-apply snapshot if re-applying
        const prevEntry = backupMap[item.name]
        backupMap[item.name] = {
          name: item.name,
          absPath: item.absPath,
          relPath: item.relPath,
          existed: prevEntry ? prevEntry.existed : item.existedBefore,
          content: prevEntry ? prevEntry.content : item.previousContent,
          postApplySha256: sha256(item.content),
        }
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true })
        const tmp = `${item.absPath}.dot.tmp.${process.pid}.${Date.now()}`
        fs.writeFileSync(tmp, item.content, 'utf8')
        fs.renameSync(tmp, item.absPath)
        job.localFileMap[item.name].sha256 = sha256(item.content)
      }
      appliedList.push({ name: item.name, path: item.relPath, bytes: item.bytes })
    }

    if (!dryRun) {
      atomicWriteJson(backupFile, { savedAt: new Date().toISOString(), files: backupMap })
      const appliedMeta = {
        at: new Date().toISOString(),
        files: appliedList.map(a => a.path),
        can_revert: true,
      }
      this.jobStore.update(jobId, { applied: appliedMeta, reverted: null, localFileMap: job.localFileMap })
      this._emit('job_applied', { job_id: jobId, applied: appliedMeta })
    }

    return {
      ok: true,
      job_id: jobId,
      dry_run: dryRun,
      can_revert: !dryRun,
      workspace_root: realRoot,
      applied: appliedList,
    }
  }

  revertJob(jobId, { dryRun = false, force = false } = {}) {
    const job = this.jobStore.get(jobId)
    if (!job) throw new Error(`Unknown job_id: ${jobId}`)
    if (!job.workspaceRoot || !job.localFileMap) {
      throw new Error(`Job ${jobId} has no workspace_root mapping`)
    }
    const backupFile = this._backupFilePath(jobId)
    if (!fs.existsSync(backupFile)) {
      throw new Error(`No pre-apply backup found for job ${jobId} (either not applied yet or already reverted)`)
    }
    const parsed = JSON.parse(fs.readFileSync(backupFile, 'utf8'))
    const entries = Object.values(parsed?.files || {})
    if (entries.length === 0) {
      throw new Error(`Backup for job ${jobId} is empty`)
    }

    const realRoot = resolveWorkspaceRoot(job.workspaceRoot)
    const allowedRoots = this._authorizedRoots(realRoot)
    const conflicts = []
    const plan = []

    for (const entry of entries) {
      const checked = resolveInsideWorkspace(realRoot, entry.absPath, { allowMissing: true })
      assertAuthorizedTarget(realRoot, checked.absPath, allowedRoots)
      if (!force) {
        if (!fs.existsSync(checked.absPath)) {
          conflicts.push(checked.relPath)
        } else {
          const currentDisk = fs.readFileSync(checked.absPath, 'utf8')
          if (entry.postApplySha256 && sha256(currentDisk) !== entry.postApplySha256) {
            conflicts.push(checked.relPath)
          }
        }
      }
      plan.push({ ...entry, absPath: checked.absPath, relPath: checked.relPath })
    }

    if (conflicts.length > 0) {
      const err = new Error(`Local files were modified after dot_apply (pass force=true to revert anyway): ${conflicts.join(', ')}`)
      err.code = 'CONFLICT'
      err.conflicts = conflicts
      throw err
    }

    const revertedList = []
    for (const item of plan) {
      if (!dryRun) {
        if (!item.existed) {
          if (fs.existsSync(item.absPath)) fs.unlinkSync(item.absPath)
          if (job.localFileMap[item.name]) job.localFileMap[item.name].sha256 = sha256('')
        } else {
          fs.mkdirSync(path.dirname(item.absPath), { recursive: true })
          const tmp = `${item.absPath}.dot.rev.${process.pid}.${Date.now()}`
          fs.writeFileSync(tmp, item.content, 'utf8')
          fs.renameSync(tmp, item.absPath)
          if (job.localFileMap[item.name]) job.localFileMap[item.name].sha256 = sha256(item.content)
        }
      }
      revertedList.push({
        name: item.name,
        path: item.relPath,
        action: item.existed ? 'restored' : 'deleted_new_file',
      })
    }

    if (!dryRun) {
      try { fs.unlinkSync(backupFile) } catch {}
      const revertedMeta = {
        at: new Date().toISOString(),
        files: revertedList.map(r => r.path),
      }
      this.jobStore.update(jobId, { applied: null, reverted: revertedMeta, localFileMap: job.localFileMap })
      this._emit('job_reverted', { job_id: jobId, reverted: revertedMeta })
    }

    return {
      ok: true,
      job_id: jobId,
      dry_run: dryRun,
      workspace_root: realRoot,
      reverted: revertedList,
    }
  }

  cancel(jobId, reason = 'cancelled by user') {
    const job = this.jobStore.get(jobId)
    if (!job) return { ok: false, status: 'unknown', job_id: jobId }
    if (job.status !== 'running') {
      return { ok: false, status: job.status, job_id: jobId, message: `Job is already ${job.status}` }
    }
    const finAt = new Date().toISOString()
    this.jobStore.update(jobId, {
      status: 'cancelled',
      agents: finalizeStrandedAgents(job.agents, 'cancelled', finAt),
      error: reason,
      finishedAt: finAt,
    })
    const ctl = this.activeControllers.get(jobId)
    if (ctl) ctl.abort()
    this._emit('job_cancelled', this.formatJob(this.jobStore.get(jobId)))
    return { ok: true, status: 'cancelled', job_id: jobId }
  }

  archiveJob(jobId, archived = true) {
    const updated = this.jobStore.setArchived(jobId, Boolean(archived))
    if (!updated) {
      const err = new Error(`Unknown job_id: ${jobId}`)
      err.code = 'NOT_FOUND'
      throw err
    }
    const formatted = this.formatJob(updated)
    this._emit('job_updated', formatted)
    return { ok: true, job_id: jobId, archived: formatted.archived, job: formatted }
  }

  deleteJob(jobId) {
    const existing = this.jobStore.get(jobId)
    if (!existing) {
      const err = new Error(`Unknown job_id: ${jobId}`)
      err.code = 'NOT_FOUND'
      throw err
    }
    if (existing.status === 'running') {
      const ctl = this.activeControllers.get(jobId)
      if (ctl) ctl.abort()
      this.activeControllers.delete(jobId)
    }
    this.jobStore.delete(jobId)
    this._emit('job_deleted', { job_id: jobId })
    return { ok: true, job_id: jobId }
  }

  batchJobs({ action, jobIds = null, filter = null } = {}) {
    if (!['archive', 'unarchive', 'delete'].includes(action)) {
      throw new Error('action must be one of: archive, unarchive, delete')
    }
    let targets = []
    if (Array.isArray(jobIds) && jobIds.length > 0) {
      targets = jobIds
        .map(id => this.jobStore.jobs[String(id)])
        .filter(Boolean)
    } else if (filter) {
      const all = Object.values(this.jobStore.jobs || {})
      if (filter === 'error') {
        targets = all.filter(j => !j.archived && j.status !== 'running' && ['error', 'cancelled', 'interrupted'].includes(j.status))
      } else if (filter === 'archived') {
        targets = all.filter(j => Boolean(j.archived) && j.status !== 'running')
      } else if (filter === 'done') {
        targets = all.filter(j => !j.archived && j.status === 'done')
      } else {
        throw new Error('filter must be one of: error, archived, done')
      }
    } else {
      throw new Error('Either job_ids or filter is required')
    }

    const affectedIds = []
    for (const j of targets) {
      if (action === 'archive') {
        this.archiveJob(j.id, true)
        affectedIds.push(j.id)
      } else if (action === 'unarchive') {
        this.archiveJob(j.id, false)
        affectedIds.push(j.id)
      } else if (action === 'delete') {
        this.deleteJob(j.id)
        affectedIds.push(j.id)
      }
    }
    return { ok: true, action, count: affectedIds.length, affected_ids: affectedIds }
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
    this.jobStore.flushSave?.()
  }

  formatJob(job, { includeFullContent } = {}) {
    if (!job) return null
    const now = Date.now()
    const startTs = Date.parse(job.startedAt || job.createdAt || '') || now
    const endTs = job.finishedAt ? Date.parse(job.finishedAt) : now
    const elapsedSeconds = Math.max(0, Math.round((endTs - startTs) / 1000))
    const lastEventTs = Date.parse(job.lastEventAt || job.startedAt || job.createdAt || '') || startTs
    const lastEventSecondsAgo = job.status === 'running' ? Math.max(0, Math.round((now - lastEventTs) / 1000)) : 0

    const rawAgents = Array.isArray(job.agents) ? job.agents : []
    const agents = job.status === 'running'
      ? rawAgents
      : finalizeStrandedAgents(rawAgents, job.status, job.finishedAt)
    const agentsCompleted = agents.filter(a => a.status === 'completed').length

    const showFull = includeFullContent !== undefined
      ? includeFullContent
      : (job.args?.include_full_content !== false)

    let resultOut = job.result || null
    const hasStoredChanges = Boolean(
      (Array.isArray(job.result?.changes) && job.result.changes.length > 0) ||
      (Array.isArray(job.result?.changesMeta) && job.result.changesMeta.length > 0)
    )
    if (!showFull && resultOut) {
      if (Array.isArray(resultOut.changesMeta) && resultOut.changesMeta.length > 0 && !Array.isArray(resultOut.changes)) {
        resultOut = {
          ...resultOut,
          changes: resultOut.changesMeta.map(c => ({
            name: c.name,
            rel_path: job.localFileMap?.[c.name]?.relPath || c.name,
            bytes: c.bytes,
          })),
        }
      } else if (Array.isArray(resultOut.changes) && resultOut.changes.length > 0) {
        resultOut = {
          ...resultOut,
          changes: resultOut.changes.map(c => ({
            name: c.name,
            rel_path: job.localFileMap?.[c.name]?.relPath || c.name,
            bytes: Buffer.byteLength(c.content || ''),
          })),
        }
      }
    } else if (showFull && resultOut && resultOut.hasExternalChanges && !Array.isArray(resultOut.changes)) {
      const hydrated = this.jobStore.get(job.id)
      resultOut = hydrated?.result || resultOut
    }

    return {
      job_id: job.id,
      source: job.source || 'mcp',
      status: job.status,
      archived: Boolean(job.archived),
      archived_at: job.archivedAt || null,
      created_at: job.createdAt,
      finished_at: job.finishedAt || null,
      elapsed_seconds: elapsedSeconds,
      last_event_seconds_ago: lastEventSecondsAgo,
      task: job.promptHead || '',
      prompt: job.prompt || job.promptHead || '',
      model: resultOut?.model || job.args?.model || null,
      requested_model: job.args?.model || null,
      model_downgrade: resultOut?.model_downgrade || null,
      effort: job.args?.effort || null,
      requested_effort: job.args?.requestedEffort || job.args?.effort || null,
      effort_clamped: Boolean(job.args?.effortClamped),
      panel_overridden: Boolean(job.args?.panelOverridden),
      preset: job.args?.presetApplied || null,
      strategy: job.args?.strategy || 'cloud',
      subagents_meta: job.args?.subagentsMeta || null,
      count: job.args?.count || null,
      mode: job.args?.mode || 'readonly',
      session: job.args?.session || null,
      matched_session_reason: job.args?.matchedSessionReason || null,
      parent_followup: job.args?.followup || null,
      workspace_root: job.workspaceRoot || null,
      packing_report: job.packingReport || null,
      token_usage: this.tokenStats ? this.tokenStats.getJobUsage(job) : (job.tokenUsage || null),
      applied: job.applied || null,
      reverted: job.reverted || null,
      can_apply: Boolean(job.status === 'done' && job.workspaceRoot && job.localFileMap && hasStoredChanges),
      can_revert: Boolean(job.applied?.can_revert),
      files: job.args?.filesMeta || [],
      progress: job.progress || [],
      agents,
      agents_seen: agents.length,
      agents_completed: agentsCompleted,
      followup: resultOut?.followup || null,
      result: resultOut,
      error: job.error || null,
      error_code: job.error_code || null,
    }
  }

  formatJobSummary(job) {
    const f = this.formatJob(job)
    return {
      job_id: f.job_id,
      source: f.source,
      status: f.status,
      archived: f.archived,
      archived_at: f.archived_at,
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
