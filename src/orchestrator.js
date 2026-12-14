'use strict'

const { VALID_EFFORTS, VALID_MODES, clampEffortToCap, effectiveTimeoutsForEffort, detectModelDowngrade } = require('./config')
const { buildDiffsForChanges } = require('./diff')
const { buildDeltaReadonlyPayload } = require('./context-packer')

const VALID_STRATEGIES = ['auto', 'cloud', 'parallel', 'pipeline']

/**
 * Best-effort extraction of per-subagent specs when the user writes inline per-subagent effort hints, e.g.:
 * "1(medium): 检查画面瑕疵 2(xhigh): 深度评估视频质量"
 * or "子代理1用medium查日志；子代理2用xhigh重构"
 */
function parseInlineSubagents(prompt) {
  const text = String(prompt || '').trim()
  if (!text) return null

  // Pattern 1: numbered items with explicit effort in parens: 1(medium): ... 2(xhigh): ...
  const parenRe = /(?:^|[\n\r;；。])\s*(?:子代理\s*)?([1-4])\s*[（(]\s*(low|medium|high|xhigh|max|ultra|persistent)\s*[）)]\s*[:：.、]?\s*([^\n\r]+)/gi
  const parenMatches = [...text.matchAll(parenRe)]
  if (parenMatches.length >= 2) {
    return parenMatches.slice(0, 4).map((m, idx) => ({
      role: `subagent_${idx + 1}`,
      effort: m[2].toLowerCase(),
      prompt: m[3].trim(),
    }))
  }

  // Pattern 2: "子代理1用medium..." / "代理2用xhigh..."
  const cnRe = /(?:子代理|代理|角色|agent)\s*([1-4一二两三四])[^，,。；;\n]{0,12}?(?:用|使用|设为|effort\s*[=:：]?\s*)(low|medium|high|xhigh|max|ultra|persistent)\s*[,，:：]?\s*([^；;\n]+)/gi
  const cnMatches = [...text.matchAll(cnRe)]
  if (cnMatches.length >= 2) {
    return cnMatches.slice(0, 4).map((m, idx) => ({
      role: `subagent_${idx + 1}`,
      effort: m[2].toLowerCase(),
      prompt: m[3].trim(),
    }))
  }

  return null
}

function sanitizeRoleSlug(role, fallbackIndex) {
  const cleaned = String(role || '')
    .trim()
    .replace(/^\/root\//, '')
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return cleaned || `subagent_${fallbackIndex + 1}`
}

function normalizeSubagents(rawSubagents, { defaultEffort, maxEffort, defaultModel, defaultMode, hasFiles }) {
  if (!Array.isArray(rawSubagents) || rawSubagents.length === 0) return null
  if (rawSubagents.length > 4) {
    throw new Error('subagents cannot exceed 4 items')
  }
  return rawSubagents.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`subagents[${idx}] must be an object`)
    }
    const role = String(item.role || `subagent_${idx + 1}`).trim().slice(0, 80)
    const taskPrompt = String(item.prompt || '').trim()
    if (!taskPrompt) {
      throw new Error(`subagents[${idx}].prompt must be a non-empty string`)
    }
    const reqEffort = item.effort !== undefined && item.effort !== '' ? String(item.effort).trim() : defaultEffort
    if (!VALID_EFFORTS.includes(reqEffort)) {
      throw new Error(`subagents[${idx}].effort is invalid: ${reqEffort}`)
    }
    const { applied: appliedEffort, clamped } = clampEffortToCap(reqEffort, maxEffort)
    const model = item.model ? String(item.model).trim() : defaultModel
    if (!/^gpt-\d[\w.-]*$/.test(model)) {
      throw new Error(`subagents[${idx}].model is invalid: ${model}`)
    }
    let mode = item.mode && VALID_MODES.includes(item.mode) ? item.mode : defaultMode
    if (mode === 'workspace_write' && !hasFiles) mode = 'readonly'
    return {
      index: idx,
      role,
      slug: sanitizeRoleSlug(role, idx),
      path: `/root/${sanitizeRoleSlug(role, idx)}`,
      prompt: taskPrompt,
      requestedEffort: reqEffort,
      effort: appliedEffort,
      effortClamped: clamped,
      model,
      mode,
    }
  })
}

function shouldUseLocalOrchestrator({ strategy, subagents, defaultStrategy, hasParentRoleFollowups = false }) {
  const effective = strategy && strategy !== 'auto' ? strategy : defaultStrategy
  if (effective === 'parallel' || effective === 'pipeline') {
    return { useLocal: true, mode: effective }
  }
  if (effective === 'cloud') {
    return { useLocal: false, mode: 'cloud' }
  }
  // auto: only split into multiple local upstream calls when subagents genuinely differ in effort/model/mode
  // or are resuming dedicated per-role thread chains; homogeneous roles pack into 1 single cloud delegate call (saves 50% quota!)
  if (Array.isArray(subagents) && subagents.length >= 1) {
    const distinctSpecs = new Set(subagents.map(s => `${s.effort}|${s.model}|${s.mode}`))
    if (distinctSpecs.size > 1 || hasParentRoleFollowups) {
      return { useLocal: true, mode: 'parallel' }
    }
  }
  return { useLocal: false, mode: 'cloud' }
}

function buildCloudRolePackPrompt(overallPrompt, subagents = []) {
  if (!Array.isArray(subagents) || subagents.length === 0) return overallPrompt
  const roleLines = subagents.map((s, idx) => {
    const cleanInst = String(s.prompt || '').split('\n\nUser Task:\n')[0].trim()
    return `${idx + 1}. Role "${s.role}": ${cleanInst}`
  })
  return [
    overallPrompt,
    '',
    `[Subagent Role Assignments — Spawn ${subagents.length} parallel subagents matching these exact roles]`,
    ...roleLines,
  ].join('\n').slice(0, 32000)
}

function buildWriteScopeNotice(editableSlotNames = [], readonlySlotNames = []) {
  if (!Array.isArray(readonlySlotNames) || readonlySlotNames.length === 0) return ''
  if (!Array.isArray(editableSlotNames) || editableSlotNames.length === 0) return ''
  return [
    '',
    '[Workspace Write Scope]',
    `Editable files (ONLY modify these): ${editableSlotNames.join(', ')}`,
    `Read-only reference context (DO NOT modify or include in file changes): ${readonlySlotNames.join(', ')}`,
  ].join('\n')
}

function filterEditableChanges(changes = [], editableSlotNames = [], readonlySlotNames = []) {
  if (!Array.isArray(changes) || changes.length === 0) {
    return { kept: [], ignoredReadonly: [] }
  }
  if (!Array.isArray(readonlySlotNames) || readonlySlotNames.length === 0) {
    return { kept: changes, ignoredReadonly: [] }
  }
  const readonlySet = new Set(readonlySlotNames)
  const editableSet = editableSlotNames.length > 0 ? new Set(editableSlotNames) : null
  const kept = []
  const ignoredReadonly = []
  for (const ch of changes) {
    if (readonlySet.has(ch.name) || (editableSet && !editableSet.has(ch.name))) {
      ignoredReadonly.push(ch.name)
    } else {
      kept.push(ch)
    }
  }
  return { kept, ignoredReadonly }
}

async function runSingleSubagent({
  bridgeClient,
  spec,
  fullPrompt,
  fallbackCleanPrompt = null,
  files,
  fallbackFullFiles = null,
  followup,
  signal,
  jobTimeoutMs,
  idleTimeoutMs,
  antiDowngradeRetry = true,
  runWithStreamSlot,
  getHistoryRecap,
  onFollowupRecovered,
  onStatus,
  onProgress,
}) {
  const id = `local_${spec.index + 1}_${spec.slug}`
  const startedAt = new Date().toISOString()
  const baseAgent = {
    id,
    path: spec.path,
    role: spec.role,
    status: 'started',
    model: spec.model,
    effort: spec.effort,
    startedAt,
    completedAt: null,
    duration_ms: null,
  }
  onStatus?.(baseAgent)

  const payload = {
    prompt: fullPrompt,
    count: 1,
    model: spec.model,
    effort: spec.effort,
    mode: spec.mode,
    files,
  }
  if (followup) payload.followup = followup

  const invoke = fn => (runWithStreamSlot ? runWithStreamSlot(fn, signal) : fn())
  const effTimeouts = effectiveTimeoutsForEffort(spec.effort, { jobTimeoutMs, idleTimeoutMs })

  let raw
  let dg
  let recoveredFromModel = null
  let didDowngradeRetry = false
  try {
    try {
      raw = await invoke(() => bridgeClient.delegateStream(payload, {
        signal,
        jobTimeoutMs: effTimeouts.jobTimeoutMs,
        idleTimeoutMs: effTimeouts.idleTimeoutMs,
        onEvent: ev => {
          if (ev.type === 'progress' && ev.text) {
            onProgress?.(`[${spec.role}] ${ev.text}`)
          }
        },
      }))
    } catch (err) {
      if (payload.followup && /上次任务不可用/.test(err?.message || '')) {
        const recap = getHistoryRecap ? getHistoryRecap(payload.followup, spec.slug) : ''
        const basePrompt = fallbackCleanPrompt || payload.prompt
        const recoveredPrompt = recap
          ? `${recap}${basePrompt}`.slice(0, 32000)
          : basePrompt
        const retryPayload = {
          ...payload,
          prompt: recoveredPrompt,
          files: fallbackFullFiles || files,
        }
        delete retryPayload.followup
        onFollowupRecovered?.(Boolean(recap), spec.slug)
        raw = await invoke(() => bridgeClient.delegateStream(retryPayload, {
          signal,
          jobTimeoutMs: effTimeouts.jobTimeoutMs,
          idleTimeoutMs: effTimeouts.idleTimeoutMs,
          onEvent: ev => {
            if (ev.type === 'progress' && ev.text) {
              onProgress?.(`[${spec.role}] ${ev.text}`)
            }
          },
        }))
      } else {
        throw err
      }
    }

    dg = detectModelDowngrade(spec.model, raw)
    if (dg.downgraded && antiDowngradeRetry) {
      didDowngradeRetry = true
      const firstDownModel = dg.toModel
      onProgress?.(`[${spec.role}] 检测到上游降级 (${spec.model} -> ${firstDownModel})，正在切断旧链开启干净会话重试…`)
      const recap = (payload.followup && getHistoryRecap) ? (getHistoryRecap(payload.followup, spec.slug) || '') : ''
      const basePrompt = fallbackCleanPrompt || payload.prompt
      const cleanPrompt = recap ? `${recap}${basePrompt}`.slice(0, 32000) : basePrompt
      const cleanPayload = {
        ...payload,
        prompt: cleanPrompt,
        files: fallbackFullFiles || files,
      }
      delete cleanPayload.followup
      raw = await invoke(() => bridgeClient.delegateStream(cleanPayload, {
        signal,
        jobTimeoutMs: effTimeouts.jobTimeoutMs,
        idleTimeoutMs: effTimeouts.idleTimeoutMs,
        onEvent: ev => {
          if (ev.type === 'progress' && ev.text) {
            onProgress?.(`[${spec.role}] ${ev.text}`)
          }
        },
      }))
      dg = detectModelDowngrade(spec.model, raw)
      if (!dg.downgraded) {
        recoveredFromModel = firstDownModel
        onProgress?.(`[${spec.role}] 新会话已恢复至 ${raw.model || spec.model}`)
      }
    }
  } catch (err) {
    const failedAt = new Date().toISOString()
    onStatus?.({
      ...baseAgent,
      status: (signal?.aborted || err?.code === 'ABORT_ERR') ? 'interrupted' : 'error',
      completedAt: failedAt,
      duration_ms: Math.max(0, Date.parse(failedAt) - Date.parse(startedAt)),
    })
    throw err
  }

  const effectiveAgentModel = dg.downgraded ? dg.toModel : (raw.model || spec.model)
  const completedAt = new Date().toISOString()
  const durationMs = Math.max(0, Date.parse(completedAt) - Date.parse(startedAt))
  const doneAgent = {
    ...baseAgent,
    status: 'completed',
    model: effectiveAgentModel,
    requested_model: spec.model,
    downgraded: dg.downgraded,
    recovered_from: recoveredFromModel,
    completedAt,
    duration_ms: durationMs,
  }
  onStatus?.(doneAgent)

  return {
    agent: doneAgent,
    reply: {
      role: spec.role,
      content: raw.summary || '',
      agent_id: id,
      path: spec.path,
      status: 'completed',
      model: effectiveAgentModel,
      requested_model: spec.model,
      downgraded: dg.downgraded,
      recovered_from: recoveredFromModel,
      effort: spec.effort,
      duration_ms: durationMs,
    },
    changes: Array.isArray(raw.changes) ? raw.changes : [],
    // Quarantine tainted threadId whenever model was downgraded so next turn never inherits 5.6-luna lock
    followup: dg.downgraded ? null : (raw.followup || null),
    downgrade: dg.downgraded
      ? {
          downgraded: true,
          quarantined: true,
          retried: didDowngradeRetry,
          requested_model: spec.model,
          to_model: dg.toModel,
          effective_models: dg.effectiveModels,
        }
      : (recoveredFromModel
          ? {
              downgraded: false,
              recovered: true,
              retried: true,
              requested_model: spec.model,
              recovered_from: recoveredFromModel,
            }
          : null),
  }
}

function allocateSubagentContinuations({ subagents = [], followup = null, parentRoleFollowups = null, getHistoryRecap = null }) {
  const usedTokens = new Set()
  const plan = new Map() // index -> { followup: string|undefined, recap: string }
  const roleMap = parentRoleFollowups && typeof parentRoleFollowups === 'object' ? parentRoleFollowups : null

  // Pass 1: exact per-role native thread match (e.g. tech_fact_qc -> prior tech_fact_qc dot_<uuid>)
  for (const spec of subagents) {
    if (roleMap) {
      const tok = roleMap[spec.slug] || roleMap[spec.role]
      if (tok && typeof tok === 'string' && tok.startsWith('dot_') && !usedTokens.has(tok)) {
        usedTokens.add(tok)
        plan.set(spec.index, { followup: tok, recap: '', mode: 'role_chain' })
      }
    }
  }

  // Pass 2: if no role matched at all and a single parent followup exists, attach native chain to subagent 0
  if (plan.size === 0 && followup && typeof followup === 'string' && followup.startsWith('dot_') && subagents.length > 0) {
    usedTokens.add(followup)
    plan.set(subagents[0].index, { followup, recap: '', mode: 'primary_chain' })
  }

  // Pass 3: every remaining subagent without a native chain gets a local multi-turn history recap so NO branch starts cold!
  const recapAnchor = followup || (roleMap ? Object.values(roleMap).find(Boolean) : null)
  for (const spec of subagents) {
    if (plan.has(spec.index)) continue
    const recap = (recapAnchor && getHistoryRecap) ? (getHistoryRecap(recapAnchor, spec.slug) || '') : ''
    plan.set(spec.index, { followup: undefined, recap, mode: recap ? 'local_recap' : 'fresh' })
  }

  return plan
}

async function executeLocalOrchestration({
  bridgeClient,
  orchestrationMode, // 'parallel' | 'pipeline'
  overallPrompt,
  subagents,
  files,
  editableSlotNames = [],
  readonlySlotNames = [],
  currentFileHashes = null,
  parentSentHashes = null,
  followup,
  parentRoleFollowups = null,
  synthesize,
  synthesisEffort,
  model,
  signal,
  jobTimeoutMs,
  idleTimeoutMs,
  antiDowngradeRetry = true,
  runWithStreamSlot,
  getHistoryRecap,
  onFollowupRecovered,
  onAgent,
  onProgress,
}) {
  const results = []
  let currentFiles = Array.isArray(files) ? files.map(f => ({ ...f })) : []
  const scopeNotice = buildWriteScopeNotice(editableSlotNames, readonlySlotNames)
  const continuations = allocateSubagentContinuations({
    subagents,
    followup,
    parentRoleFollowups,
    getHistoryRecap,
  })
  const reusedNativeCount = [...continuations.values()].filter(c => Boolean(c.followup)).length
  const recapCount = [...continuations.values()].filter(c => !c.followup && Boolean(c.recap)).length
  const deltaBase = (reusedNativeCount > 0 && parentSentHashes)
    ? buildDeltaReadonlyPayload({
        fullFiles: files,
        editableSlotNames,
        currentFileHashes,
        parentSentHashes,
      })
    : { files, dedupedNames: [], savedBytes: 0, cacheNotice: '' }

  if (orchestrationMode === 'pipeline') {
    const reuseNote = reusedNativeCount > 0 ? `（已续接 ${reusedNativeCount}/${subagents.length} 条角色原生会话链）` : (recapCount > 0 ? '（已注入前序轮次摘要）' : '')
    onProgress?.(`本地流水线调度：共 ${subagents.length} 个阶段顺序执行${reuseNote}`)
    const priorOutputs = []
    for (let i = 0; i < subagents.length; i++) {
      signal?.throwIfAborted()
      const spec = subagents[i]
      const cont = continuations.get(spec.index) || {}
      onProgress?.(`阶段 ${i + 1}/${subagents.length}：${spec.role}（effort: ${spec.effort}${cont.followup ? ' · 续接原链' : ''}）`)

      const parts = []
      if (cont.recap) parts.push(cont.recap.trimEnd())
      parts.push(
        `You are stage ${i + 1} of ${subagents.length} in a local orchestrated pipeline. Role: ${spec.role}.`,
        `Overall user goal: ${overallPrompt}`,
        `Your specific stage task: ${spec.prompt}`,
      )
      if (priorOutputs.length > 0) {
        parts.push('\n[Previous Stage Outputs]')
        for (const p of priorOutputs) {
          parts.push(`### Stage: ${p.role} (effort: ${p.effort})\n${p.content.slice(0, 6000)}`)
        }
      }
      if (spec.mode === 'workspace_write' && scopeNotice) {
        parts.push(scopeNotice)
      }
      parts.push('\nAnswer thoroughly in the user\'s language without omitting key details.')
      const cleanStagePrompt = parts.join('\n').slice(0, 32000)
      const useStageDelta = Boolean(cont.followup && deltaBase.dedupedNames.length > 0 && i === 0)
      const stagePrompt = useStageDelta
        ? `${cleanStagePrompt}\n${deltaBase.cacheNotice}`.slice(0, 32000)
        : cleanStagePrompt

      let out
      try {
        out = await runSingleSubagent({
          bridgeClient,
          spec,
          fullPrompt: stagePrompt,
          fallbackCleanPrompt: cleanStagePrompt,
          files: useStageDelta ? deltaBase.files : currentFiles,
          fallbackFullFiles: currentFiles,
          followup: cont.followup,
          signal,
          jobTimeoutMs,
          idleTimeoutMs,
          antiDowngradeRetry,
          runWithStreamSlot,
          getHistoryRecap,
          onFollowupRecovered,
          onStatus: onAgent,
          onProgress,
        })
      } catch (stageErr) {
        if (results.length > 0 && stageErr && typeof stageErr === 'object') {
          stageErr.partialResult = {
            summary: results.map(r => `## ${r.reply.role}\n\n${r.reply.content}`).join('\n\n'),
            consolidated_summary: '',
            subagent_replies: results.map(r => r.reply),
            agents: results.map(r => r.agent),
            changes: [],
            diffs: [],
            followup: null,
          }
        }
        throw stageErr
      }
      const filteredStage = filterEditableChanges(out.changes, editableSlotNames, readonlySlotNames)
      out.changes = filteredStage.kept
      out.ignoredReadonly = filteredStage.ignoredReadonly
      results.push(out)
      priorOutputs.push({ role: spec.role, effort: spec.effort, content: out.reply.content })

      // Propagate proposed editable file changes forward into the next pipeline stage
      if (out.changes.length > 0) {
        const map = new Map(currentFiles.map(f => [f.name, f.content]))
        for (const ch of out.changes) map.set(ch.name, ch.content)
        currentFiles = [...map.entries()].map(([name, content]) => ({ name, content }))
      }
    }
  } else {
    // parallel fan-out (throttled via runWithStreamSlot semaphore)
    const desc = subagents.map(s => `${s.role}(${s.effort})`).join('、')
    const reuseNote = reusedNativeCount > 0 ? ` · 续接 ${reusedNativeCount}/${subagents.length} 角色原链` : (recapCount > 0 ? ' · 已注入历史摘要' : '')
    onProgress?.(`本地并行调度：派发 ${subagents.length} 个子代理 [${desc}]${reuseNote}`)

    const settled = await Promise.allSettled(subagents.map(spec => {
      const cont = continuations.get(spec.index) || {}
      const promptParts = []
      if (cont.recap) promptParts.push(cont.recap.trimEnd())
      promptParts.push(
        `You are an independent specialist subagent. Role: ${spec.role}.`,
        `Overall user request: ${overallPrompt}`,
        `Your dedicated task: ${spec.prompt}`,
      )
      if (spec.mode === 'workspace_write' && scopeNotice) {
        promptParts.push(scopeNotice)
      }
      promptParts.push('Provide your complete, evidence-backed analysis directly in the user\'s language.')
      const cleanPrompt = promptParts.join('\n').slice(0, 32000)
      const useBranchDelta = Boolean(cont.followup && deltaBase.dedupedNames.length > 0)
      const prompt = useBranchDelta
        ? `${cleanPrompt}\n${deltaBase.cacheNotice}`.slice(0, 32000)
        : cleanPrompt

      return runSingleSubagent({
        bridgeClient,
        spec,
        fullPrompt: prompt,
        fallbackCleanPrompt: cleanPrompt,
        files: useBranchDelta ? deltaBase.files : files,
        fallbackFullFiles: files,
        // Each role natively continues its own dedicated upstream threadId when available!
        followup: cont.followup,
        signal,
        jobTimeoutMs,
        idleTimeoutMs,
        antiDowngradeRetry,
        runWithStreamSlot,
        getHistoryRecap,
        onFollowupRecovered,
        onStatus: onAgent,
        onProgress,
      })
    }))

    if (signal?.aborted) {
      const err = new Error('Job cancelled')
      err.code = 'ABORT_ERR'
      throw err
    }

    const succeededCount = settled.filter(s => s.status === 'fulfilled').length
    if (succeededCount === 0) {
      const firstErr = settled.find(s => s.status === 'rejected')?.reason
      throw (firstErr || new Error('All subagents failed'))
    }

    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]
      const spec = subagents[i]
      if (s.status === 'fulfilled') {
        const out = s.value
        const filtered = filterEditableChanges(out.changes, editableSlotNames, readonlySlotNames)
        out.changes = filtered.kept
        out.ignoredReadonly = filtered.ignoredReadonly
        results.push(out)
      } else {
        const errMsg = s.reason?.message || String(s.reason || 'Subagent failed')
        const id = `local_${spec.index + 1}_${spec.slug}`
        results.push({
          agent: {
            id,
            path: spec.path,
            role: spec.role,
            status: 'error',
            model: spec.model,
            effort: spec.effort,
            duration_ms: null,
          },
          reply: {
            role: spec.role,
            content: `> ⚠️ 该子代理执行失败：${errMsg}`,
            agent_id: id,
            path: spec.path,
            status: 'error',
            model: spec.model,
            effort: spec.effort,
            duration_ms: null,
          },
          changes: [],
          ignoredReadonly: [],
          followup: null,
        })
      }
    }
  }

  // Merge file changes (last writer wins per filename)
  const mergedChangeMap = new Map()
  const ignoredReadonlySet = new Set()
  for (const r of results) {
    for (const ch of r.changes) {
      mergedChangeMap.set(ch.name, ch.content)
    }
    for (const ig of (r.ignoredReadonly || [])) {
      ignoredReadonlySet.add(ig)
    }
  }
  const mergedChanges = [...mergedChangeMap.entries()].map(([name, content]) => ({ name, content }))
  const diffs = buildDiffsForChanges(files, mergedChanges)

  const agents = results.map(r => r.agent)
  const subagentReplies = results.map(r => r.reply)
  const roleFollowups = {}
  for (let i = 0; i < subagents.length; i++) {
    const fu = results[i]?.followup
    if (fu) roleFollowups[subagents[i].slug] = fu
  }
  const roleFollowupsUsed = {}
  for (const spec of subagents) {
    const c = continuations.get(spec.index)
    if (c?.followup) roleFollowupsUsed[spec.slug] = c.followup
  }
  let latestFollowup = results.map(r => r.followup).filter(Boolean).pop() || null

  // Optional low-effort synthesis pass to consolidate parallel branches
  let consolidatedSummary = ''
  if (synthesize && results.length > 1) {
    onProgress?.(`正在汇总 ${results.length} 个子代理结论（effort: ${synthesisEffort}）`)
    const synthPrompt = [
      `Consolidate the independent outputs from ${results.length} specialist subagents into a concise, actionable final synthesis in the user's language.`,
      `Original user request: ${overallPrompt}`,
      '',
      ...subagentReplies.map(r => `### ${r.role} (effort: ${r.effort})\n${r.content.slice(0, 6000)}`),
      '',
      'Highlight consensus, key disagreements, and clear next actions.',
    ].join('\n').slice(0, 32000)

    const synthFollowup = (parentRoleFollowups?.__synthesis__ && !Object.values(roleFollowupsUsed).includes(parentRoleFollowups.__synthesis__))
      ? parentRoleFollowups.__synthesis__
      : undefined

    try {
      const invokeSynth = fn => (runWithStreamSlot ? runWithStreamSlot(fn, signal) : fn())
      const synthPayload = {
        prompt: synthPrompt,
        count: 1,
        model,
        effort: synthesisEffort,
        mode: 'readonly',
        files: [],
      }
      if (synthFollowup) synthPayload.followup = synthFollowup
      let synthRaw
      try {
        synthRaw = await invokeSynth(() => bridgeClient.delegateStream(synthPayload, { signal, jobTimeoutMs, idleTimeoutMs }))
      } catch (synthErr) {
        if (synthPayload.followup && /上次任务不可用/.test(synthErr?.message || '')) {
          delete synthPayload.followup
          synthRaw = await invokeSynth(() => bridgeClient.delegateStream(synthPayload, { signal, jobTimeoutMs, idleTimeoutMs }))
        } else {
          throw synthErr
        }
      }
      consolidatedSummary = synthRaw.summary || ''
      const synthDg = detectModelDowngrade(model, synthRaw)
      if (synthRaw.followup && !synthDg.downgraded) {
        latestFollowup = synthRaw.followup
        roleFollowups.__synthesis__ = synthRaw.followup
      }
    } catch {
      // If synthesis fails, still deliver all raw subagent replies gracefully
      consolidatedSummary = subagentReplies.map(r => `### ${r.role} (${r.effort})\n${r.content}`).join('\n\n')
    }
  } else if (results.length === 1) {
    consolidatedSummary = subagentReplies[0].content
  } else {
    consolidatedSummary = subagentReplies.map(r => `### ${r.role} (${r.effort})\n${r.content}`).join('\n\n')
  }

  const rawCombinedSummary = subagentReplies
    .map(r => `### [Subagent: ${r.role}]\n${r.content}`)
    .join('\n\n') + `\n\n### [Summary]\n${consolidatedSummary}`

  const downgradedEntries = results.map(r => r.downgrade).filter(d => d?.downgraded)
  const recoveredEntries = results.map(r => r.downgrade).filter(d => d?.recovered)
  let modelDowngrade = null
  if (downgradedEntries.length > 0) {
    const effSet = [...new Set(downgradedEntries.flatMap(d => d.effective_models || [d.to_model]).filter(Boolean))]
    modelDowngrade = {
      downgraded: true,
      quarantined: true,
      retried: downgradedEntries.some(d => d.retried),
      requested_model: model,
      to_model: effSet[0] || downgradedEntries[0].to_model,
      effective_models: effSet,
    }
    latestFollowup = null
  } else if (recoveredEntries.length > 0) {
    modelDowngrade = {
      downgraded: false,
      recovered: true,
      retried: true,
      requested_model: model,
      recovered_from: recoveredEntries[0].recovered_from,
    }
  }

  return {
    summary: rawCombinedSummary,
    consolidated_summary: consolidatedSummary,
    subagent_replies: subagentReplies,
    changes: mergedChanges,
    ignored_readonly_changes: ignoredReadonlySet.size ? [...ignoredReadonlySet] : undefined,
    diffs,
    followup: latestFollowup,
    role_followups: (!modelDowngrade?.quarantined && Object.keys(roleFollowups).length) ? roleFollowups : undefined,
    role_followups_used: Object.keys(roleFollowupsUsed).length ? roleFollowupsUsed : undefined,
    reused_role_chains: reusedNativeCount,
    recap_injected_branches: recapCount,
    delta_deduped_files: deltaBase.dedupedNames.length ? deltaBase.dedupedNames : undefined,
    delta_saved_bytes: deltaBase.savedBytes || 0,
    model_downgrade: modelDowngrade,
    agents,
    model: modelDowngrade?.downgraded ? modelDowngrade.to_model : model,
    requestedEffort: subagents.map(s => s.effort).join('/'),
    strategy: orchestrationMode,
  }
}

module.exports = {
  VALID_STRATEGIES,
  parseInlineSubagents,
  normalizeSubagents,
  shouldUseLocalOrchestrator,
  buildCloudRolePackPrompt,
  executeLocalOrchestration,
  allocateSubagentContinuations,
  buildWriteScopeNotice,
  filterEditableChanges,
}
