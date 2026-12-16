'use strict'

const CN_NUM = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6 }

const EDIT_INTENT_RE = /(修改|改动|改一下|修复|修一下|重构|重写|实现|加上|新增|删除|替换|补齐|优化代码|write|edit|modify|fix|refactor|implement|patch|update\s+the\s+code)/i
const REVIEW_INTENT_RE = /(审查|评估|评价|检查|看看|还有问题吗|分析|对比|总结|review|audit|evaluate|check|analyze|inspect|compare|summarize)/i
const CONTINUE_CUE_RE = /(继续|接着|上次|刚才|前面|之前|目前还有|还有问题吗|再看|追问|顺着|沿用|follow\s*-?\s*up|previous|earlier|continue|still\s+any|again)/i
const GENERIC_FILES = new Set(['readme.md', 'package.json', 'index.js', 'index.ts', 'main.py', 'app.js', 'notes.txt'])
const SYNTHETIC_FILE_RE = /^(git_diff(?:_\d+)?\.patch|repo_map(?:_\d+)?\.txt|context_bundle(?:_\d+)?\.txt|media_metrics(?:_\d+)?\.txt|command_output_\d+\.log)$/i

function extractFileFingerprint({ files = [], sourcePaths = [] } = {}) {
  const out = new Set()
  if (Array.isArray(sourcePaths) && sourcePaths.length > 0) {
    for (const p of sourcePaths) {
      const norm = String(p || '').replace(/\\/g, '/').trim().toLowerCase()
      if (norm && !SYNTHETIC_FILE_RE.test(norm)) out.add(norm)
    }
  }
  if (out.size === 0 && Array.isArray(files)) {
    for (const f of files) {
      const name = String(f?.name || '').trim().toLowerCase()
      if (name && !SYNTHETIC_FILE_RE.test(name)) out.add(name)
    }
  }
  return out
}

function isGenericPath(pathOrName) {
  const base = String(pathOrName || '').split('/').pop()
  return GENERIC_FILES.has(base)
}

function inferSubagentCount(prompt, callerCount) {
  const text = String(prompt || '')

  // 1) Explicit count request in user prompt (e.g. "开两个子代理", "派 3 个子代理", "6 subagents", "!5 ...")
  const bangLead = text.match(/^[!！](?:n)?([2-6])(?:me|l|h|x|m|u|p)?(?=\s|$)/i)
  if (bangLead) {
    return Number(bangLead[1])
  }
  const explicit = text.match(/(?:开|派|用|启|启动|拉起|分|让|拆成|拆为|使用|run|spawn|use|start)?\s*([1-6一二两三四五六])\s*(?:个|路|位|名)?\s*(?:子代理|子\s*agent|代理|sub-?agents?|agents?|角色|视角|分支|主力)/i)
  if (explicit) {
    const raw = explicit[1]
    const n = CN_NUM[raw] || Number(raw)
    if (n >= 1 && n <= 6) return n
  }

  // 2) Caller explicitly specified a valid integer count (0..6; 0 = direct chat without !)
  if (callerCount !== undefined && callerCount !== null) {
    const c = Number(callerCount)
    if (Number.isInteger(c) && c >= 0 && c <= 6) return c
  }

  // 3) Detect numbered sub-tasks (e.g. "1: ... 2: ..." or "1. ... 2. ...")
  const numbered = new Set()
  for (const m of text.matchAll(/(?:^|[\s，,。；;])([1-6])\s*[:：.、)）]\s*\S/g)) {
    numbered.add(Number(m[1]))
  }
  if (numbered.size >= 2) {
    return Math.min(6, Math.max(2, numbered.size))
  }

  return 2
}

const DEEP_TASK_CUE_RE = /(架构|安全|并发|死锁|性能|根因|深度|全面|重构|漏洞|内存泄漏|architecture|security|concurrency|deadlock|root\s+cause|deep|comprehensive|refactor|audit)/i

function inferTaskEffort(prompt, files = []) {
  const text = String(prompt || '').trim()
  const hasFiles = Array.isArray(files) && files.length > 0
  if (!hasFiles && text.length <= 48 && !DEEP_TASK_CUE_RE.test(text)) {
    return 'low'
  }
  if (!hasFiles && text.length < 400 && !DEEP_TASK_CUE_RE.test(text)) {
    return 'medium'
  }
  return 'high'
}

function inferTaskMode(prompt, files, callerMode) {
  if (!Array.isArray(files) || files.length === 0) return 'readonly'
  const text = String(prompt || '')
  const asksEdit = EDIT_INTENT_RE.test(text)
  const asksReview = REVIEW_INTENT_RE.test(text)

  if (callerMode === 'readonly' || callerMode === 'workspace_write') {
    // If prompt is clearly pure review/evaluation and does not ask to modify files, prefer readonly
    if (callerMode === 'workspace_write' && asksReview && !asksEdit) {
      return 'readonly'
    }
    return callerMode
  }

  if (asksEdit && !asksReview) return 'workspace_write'
  if (asksEdit && /(改代码|输出\s*diff|直接改|帮我改|修掉|修改文件|patch)/i.test(text)) return 'workspace_write'
  return 'readonly'
}

function tokenizeTopic(text) {
  const tokens = new Set()
  const str = String(text || '').toLowerCase()
  // Extract English words / filenames (>= 3 chars)
  for (const m of str.matchAll(/[a-z0-9_.-]{3,}/g)) {
    tokens.add(m[0])
  }
  // Extract Chinese 2-char bigrams for lightweight similarity without external NLP libs
  const zhChunks = str.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const chunk of zhChunks) {
    for (let i = 0; i < chunk.length - 1; i++) {
      tokens.add(chunk.slice(i, i + 2))
    }
  }
  return tokens
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0
  let inter = 0
  for (const item of setA) {
    if (setB.has(item)) inter++
  }
  const union = setA.size + setB.size - inter
  return union === 0 ? 0 : inter / union
}

function findMatchingConversation({ prompt, files = [], sourcePaths = [], workspaceRoot = null, model, session, jobs = [] }) {
  const now = Date.now()
  const maxAgeMs = 24 * 3600 * 1000
  const normRoot = workspaceRoot ? String(workspaceRoot).trim() : null
  const candidates = jobs
    .filter(j => {
      if (!j || j.status !== 'done' || j.archived) return false
      const fu = j.result?.followup
      const quarantined = Boolean(j.result?.model_downgrade?.quarantined)
      if ((!fu || !String(fu).startsWith('dot_')) && !quarantined) return false
      if (model && j.args?.model && j.args.model !== model) return false
      // Strict cross-project guard: two distinct workspace roots never share an implicit or named session
      if (normRoot && j.workspaceRoot && String(j.workspaceRoot).trim() !== normRoot) return false
      const ts = Date.parse(j.finishedAt || j.createdAt || '') || 0
      return ts > 0 && (now - ts) <= maxAgeMs
    })
    .sort((a, b) => (Date.parse(b.finishedAt || b.createdAt || '') || 0) - (Date.parse(a.finishedAt || a.createdAt || '') || 0))

  if (candidates.length === 0) return null

  const toMatchResult = (j, reason) => ({
    followup: j.result?.model_downgrade?.quarantined ? null : (j.result?.followup || null),
    quarantinedJobId: j.result?.model_downgrade?.quarantined ? j.id : null,
    job: j,
    reason,
  })

  // 1) Explicit session tag match
  if (session && typeof session === 'string' && session.trim()) {
    const target = session.trim().toLowerCase()
    const match = candidates.find(j => String(j.args?.session || '').trim().toLowerCase() === target)
    if (match) {
      return toMatchResult(match, `session:${session.trim()}`)
    }
  }

  // 2) Attached files fingerprint overlap (ignores synthetic packer artifacts; preserves bundled readonly paths)
  const curFiles = extractFileFingerprint({ files, sourcePaths })
  if (curFiles.size > 0) {
    let best = null
    let bestScore = 0
    for (const j of candidates) {
      const prevFiles = extractFileFingerprint({
        files: j.args?.filesMeta || [],
        sourcePaths: j.args?.sourcePaths || [],
      })
      if (prevFiles.size === 0) continue
      let shared = 0
      let sharedSpecific = 0
      for (const name of curFiles) {
        if (prevFiles.has(name)) {
          shared++
          if (!isGenericPath(name)) sharedSpecific++
        }
      }
      const jaccard = jaccardSimilarity(curFiles, prevFiles)
      if ((sharedSpecific >= 1 && jaccard >= 0.35) || (sharedSpecific >= 2) || (shared >= 2 && jaccard >= 0.5)) {
        if (jaccard > bestScore) {
          bestScore = jaccard
          best = toMatchResult(j, `files(${shared}/${curFiles.size})`)
        }
      }
    }
    if (best) return best
  }

  // 3) Continuation phrasing + topic similarity (or recent within 20 minutes)
  if (CONTINUE_CUE_RE.test(String(prompt || ''))) {
    const curTokens = tokenizeTopic(prompt)
    let best = null
    let bestSim = 0
    for (const j of candidates) {
      const prevText = `${j.prompt || j.promptHead || ''} ${(j.result?.consolidated_summary || j.result?.summary || '').slice(0, 600)}`
      const sim = jaccardSimilarity(curTokens, tokenizeTopic(prevText))
      if (sim >= 0.12 && sim > bestSim) {
        bestSim = sim
        best = toMatchResult(j, `topic(${Math.round(sim * 100)}%)`)
      }
    }
    if (best) return best

    // Fallback for explicit continuation cue: latest completed job within 20 minutes
    const latest = candidates[0]
    const latestAge = now - (Date.parse(latest.finishedAt || latest.createdAt || '') || 0)
    if (latestAge <= 20 * 60 * 1000) {
      return toMatchResult(latest, 'recent_continuation')
    }
  }

  return null
}

function jobOwnsFollowup(job, followupId) {
  if (!job || !followupId) return false
  if (job.result?.followup === followupId) return true
  const roleMap = job.result?.role_followups
  if (roleMap && typeof roleMap === 'object') {
    return Object.values(roleMap).includes(followupId)
  }
  return false
}

function findJobByFollowup(followupId, jobs = []) {
  if (!followupId) return null
  return jobs.find(j => j && j.status === 'done' && jobOwnsFollowup(j, followupId)) || null
}

function advanceStaleFollowup(requestedFollowup, jobs = []) {
  if (!requestedFollowup || !String(requestedFollowup).startsWith('dot_')) {
    return { followup: requestedFollowup, advancedFrom: null }
  }
  // Walk forward if a completed job already consumed requestedFollowup (or its parent job's role_followups) and produced a newer followup
  let current = requestedFollowup
  const visited = new Set([current])
  for (let hop = 0; hop < 10; hop++) {
    const ownerJob = findJobByFollowup(current, jobs)
    const canonicalCurrent = ownerJob?.result?.followup || current
    const child = jobs
      .filter(j => {
        if (!j || j.status !== 'done' || !j.result?.followup) return false
        if (j.args?.followup === current || j.args?.followup === canonicalCurrent) return true
        const consumedRoles = j.args?.roleFollowupsUsed
        if (consumedRoles && typeof consumedRoles === 'object') {
          return Object.values(consumedRoles).includes(current)
        }
        return false
      })
      .sort((a, b) => (Date.parse(b.finishedAt || b.createdAt || '') || 0) - (Date.parse(a.finishedAt || a.createdAt || '') || 0))[0]
    if (!child || visited.has(child.result.followup)) break
    current = child.result.followup
    visited.add(current)
  }
  return {
    followup: current,
    advancedFrom: current !== requestedFollowup ? requestedFollowup : null,
  }
}

function buildLocalHistoryRecap(followupOrJobId, jobs = [], { roleSlug = null } = {}) {
  if (!followupOrJobId) return ''
  // Collect up to 3 turns along the chain ending at followupOrJobId (supports dot_<uuid> OR job:<id> for quarantined turns)
  const turns = []
  let target = followupOrJobId
  const seenJobs = new Set()
  for (let i = 0; i < 3 && target; i++) {
    const job = String(target).startsWith('job:')
      ? jobs.find(j => j && j.status === 'done' && j.id === String(target).slice(4))
      : (findJobByFollowup(target, jobs) || jobs.find(j => j && j.status === 'done' && j.args?.followup === target))
    if (!job || seenJobs.has(job.id)) break
    seenJobs.add(job.id)

    let roleSpecific = ''
    if (roleSlug && Array.isArray(job.result?.subagent_replies)) {
      const matchedReply = job.result.subagent_replies.find(r => {
        const slug = String(r?.path || '').replace(/^\/root\//, '') || String(r?.role || '')
        return slug === roleSlug || r?.role === roleSlug
      })
      if (matchedReply?.content) {
        roleSpecific = String(matchedReply.content).slice(0, 2800)
      }
    }

    const consolidated = String(job.result?.consolidated_summary || job.result?.summary || '').slice(
      0,
      roleSpecific ? 2200 : 4000,
    )

    turns.unshift({
      task: String(job.prompt || job.promptHead || '').slice(0, 1200),
      roleSpecific,
      summary: consolidated,
    })
    target = job.args?.followup || null
  }
  if (turns.length === 0) return ''

  const lines = ['[Continued Context from Previous Dot Turn]']
  turns.forEach((t, idx) => {
    lines.push(`Turn ${idx + 1} Request: ${t.task}`)
    if (t.roleSpecific) {
      lines.push(`Turn ${idx + 1} Your Prior Role Findings (${roleSlug}): ${t.roleSpecific}`)
    }
    if (t.summary && t.summary !== t.roleSpecific) {
      lines.push(`Turn ${idx + 1} Consolidated Summary: ${t.summary}`)
    }
  })
  lines.push('[Current Request]')
  return lines.join('\n') + '\n'
}

module.exports = {
  inferSubagentCount,
  inferTaskEffort,
  inferTaskMode,
  findMatchingConversation,
  findJobByFollowup,
  advanceStaleFollowup,
  buildLocalHistoryRecap,
}
