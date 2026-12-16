'use strict'

const crypto = require('node:crypto')
const { CALPICO_BASE_URL } = require('./account-manager')

const EFFORT_TO_BANG_CODE = Object.freeze({
  low: 'l',
  medium: 'me',
  high: 'h',
  xhigh: 'x',
  max: 'm',
  ultra: 'u',
  persistent: 'p',
})

const BANG_CODE_TO_EFFORT = Object.freeze({
  l: 'low',
  me: 'medium',
  h: 'high',
  x: 'xhigh',
  m: 'max',
  u: 'ultra',
  p: 'persistent',
})

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Job cancelled')
      err.code = 'ABORT_ERR'
      return reject(err)
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      const err = new Error('Job cancelled')
      err.code = 'ABORT_ERR'
      reject(err)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Parse an explicit leading `!<params> <body>` or `！<params>\n<body>` if the caller wrote one directly.
 * Grammar from Dot's gateway instruction:
 *   !<optional params><space or newline><body>
 *   params (case-insensitive, no spaces): optional `n`, optional `[2-6]`, optional `Me|L|H|X|M|U|P`.
 */
function parseExplicitBangHeader(rawText) {
  const s = String(rawText || '')
  const m = s.match(/^([!！])([A-Za-z0-9]{0,6})(?:[ \t]+|\r?\n)([\s\S]*)$/)
  if (!m) return null
  let rest = m[2].toLowerCase()
  let forceNew = false
  let multiCount = null
  let effort = 'persistent'

  // Extract 'me' before single letters 'm' / 'n'
  if (rest.includes('me')) {
    effort = 'medium'
    rest = rest.replace('me', '')
  }
  if (rest.includes('n')) {
    forceNew = true
    rest = rest.replace('n', '')
  }
  const digitMatch = rest.match(/[2-6]/)
  if (digitMatch) {
    multiCount = Number(digitMatch[0])
    rest = rest.replace(digitMatch[0], '')
  }
  if (rest.length > 0) {
    if (BANG_CODE_TO_EFFORT[rest]) {
      effort = BANG_CODE_TO_EFFORT[rest]
      rest = ''
    } else {
      // Not a valid Dot gateway header (e.g. "!important note")
      return null
    }
  }

  const rawHeader = `!${m[2]}`
  return {
    explicit: true,
    header: rawHeader,
    body: m[3],
    isSubagentMode: true,
    isModeB: multiCount !== null,
    count: multiCount !== null ? multiCount : 1,
    forceNew: multiCount !== null ? true : forceNew,
    effort,
  }
}

function buildDotCommandHeader({ count = 2, effort = 'persistent', newSession = false, rawPrompt = '' } = {}) {
  const trimmed = String(rawPrompt || '').trim()
  const explicit = parseExplicitBangHeader(trimmed)
  if (explicit) {
    return explicit
  }

  const numCount = Number(count)
  // count === 0 -> Direct chat with outer Dot (no `!` prefix, does not spawn subagents or disturb active main agent)
  if (numCount === 0) {
    return {
      explicit: false,
      header: '',
      body: trimmed,
      isSubagentMode: false,
      isModeB: false,
      count: 0,
      forceNew: false,
      effort: 'direct',
    }
  }

  const normEffort = String(effort || 'persistent').toLowerCase()
  const effCode = EFFORT_TO_BANG_CODE[normEffort] || 'p'

  // Mode B: count in 2..6 -> `!<N><effortCode>` (parallel N independent mains, always new session)
  if (numCount >= 2) {
    const clampedN = Math.min(6, Math.max(2, Math.trunc(numCount)))
    const header = `!${clampedN}${effCode === 'p' ? '' : effCode}`
    return {
      explicit: false,
      header,
      body: trimmed,
      isSubagentMode: true,
      isModeB: true,
      count: clampedN,
      forceNew: true,
      effort: BANG_CODE_TO_EFFORT[effCode] || 'persistent',
    }
  }

  // Mode A: count === 1 -> `!<[n]><effortCode>` (1 Main + 1 Low companion; continues active main unless `n` is present)
  const nFlag = newSession ? 'n' : ''
  const effPart = effCode === 'p' ? '' : effCode
  const header = `!${nFlag}${effPart}`
  return {
    explicit: false,
    header,
    body: trimmed,
    isSubagentMode: true,
    isModeB: false,
    count: 1,
    forceNew: Boolean(newSession),
    effort: BANG_CODE_TO_EFFORT[effCode] || 'persistent',
  }
}

function normalizeReportedEffort(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return 'persistent'
  if (s.startsWith('low')) return 'low'
  if (s.startsWith('medium')) return 'medium'
  if (s.startsWith('xhigh') || s.includes('extra')) return 'xhigh'
  if (s.startsWith('high')) return 'high'
  if (s.startsWith('max')) return 'max'
  if (s.startsWith('ultra')) return 'ultra'
  if (s.startsWith('persistent')) return 'persistent'
  return s
}

function parseSubagentAck(text) {
  const s = String(text || '').trim()
  if (!s) return null
  const isAckHeader =
    /(?:^|\n)\s*已开启子代理数量\s*[:：]\s*(\d+)/.test(s) ||
    (/(?:^|\n)\s*会话模式\s*[:：]/.test(s) && /子代理\s*\d+/.test(s))
  // Ensure a combined message that already contains Phase 2 `### 子代理 1` body isn't treated as ack-only
  if (!isAckHeader || /(?:^|\n)\s*#{2,4}\s*(?:\[Subagent:|子代理\s*[1-6])/i.test(s)) {
    return null
  }

  const sessionMatch = s.match(/会话模式\s*[:：]\s*([^\n]+)/)
  const countMatch = s.match(/已开启子代理数量\s*[:：]\s*(\d+)/)
  const agents = []
  const lineRe = /-\s*子代理\s*(\d+)(?:[（(]([^）)]+)[）)])?\s*[:：]\s*模型\s*=\s*([^｜|\n]+)(?:[｜|]\s*推理程度\s*=\s*([^\n]+))?/g
  for (const m of s.matchAll(lineRe)) {
    const idx = Number(m[1]) || (agents.length + 1)
    const role = (m[2] || `子代理 ${idx}`).trim()
    const rawModel = (m[3] || 'GPT-6.3 Astra').trim()
    const normModel = rawModel.toLowerCase().replace(/\s+/g, '-')
    const effort = normalizeReportedEffort(m[4] || 'persistent')
    const companion = /陪跑/.test(role)
    agents.push({
      id: `calpico_sub_${idx}`,
      path: `/root/${role.replace(/\s+/g, '_')}`,
      role,
      companion,
      status: 'started',
      model: normModel.startsWith('gpt-') ? normModel : rawModel,
      effort,
    })
  }

  const isModeA = agents.some(a => a.companion)
  return {
    sessionMode: sessionMatch ? sessionMatch[1].trim() : null,
    count: countMatch ? Number(countMatch[1]) : agents.length,
    isModeA,
    agents,
    raw: s,
  }
}

function stripLeadingPhase2Rule(text) {
  return String(text || '').replace(/^\s*---[ \t]*\r?\n/, '').trim()
}

function countDistinctSubagentSections(joinedText) {
  const s = String(joinedText || '')
  if (!s) return 0
  const numbered = new Set()
  for (const m of s.matchAll(/(?:^|\r?\n)[ \t]*#{2,4}[ \t]*(?:子代理|Subagent|Agent)[ \t]*([1-6])\b/gi)) {
    numbered.add(Number(m[1]))
  }
  if (numbered.size > 0) return numbered.size
  const tagged = [...s.matchAll(/(?:^|\r?\n)[ \t]*#{2,4}[ \t]*\[(?:Subagent|子代理)\s*[:：][^\]]+\]/gi)]
  return tagged.length
}

function isExplicitSubagentRefusal(text) {
  const s = String(text || '')
  return /(不具备.*并行.*子代理|无法开启子代理|不能开启子代理|当前环境不支持子代理)/i.test(s)
}

function isDirectSubstantiveDeliverable(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (countDistinctSubagentSections(s) > 0) return true
  if (/<dot_edit\b/i.test(s)) return true
  if (/^\s*---[ \t]*\r?\n/.test(s)) return true
  if (/```[\s\S]{20,}```/.test(s)) return true
  if (/(?:^|\r?\n)#{1,4}[ \t]+\S/.test(s)) return true
  if (/\|[-:\s]{3,}\|/.test(s)) return true
  if (s.length >= 240) return true
  return false
}

function isPostAckMidRunCommentary(text, { editMode = false } = {}) {
  const s = String(text || '').trim()
  if (!s || s.length >= 200) return false
  if (isDirectSubstantiveDeliverable(s)) return false
  if (editMode) return true
  return /^(收到|目前只在|目前正在|正在准备|正在处理|稍等|我先|先在隔离工作区)/.test(s)
}

function isComputerUsePrompt(msg) {
  if (!msg) return false
  if (msg.elicitation) return true
  const t = String(msg.content?.text || '')
  return /(正在请求.*权限|请确认是否允许|需要在桌面确认|请求接管电脑|approve this action|allow computer use|take over control)/i.test(t)
}

function stripOuterFence(code) {
  const trimmed = String(code || '').replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  const fenceMatch = trimmed.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/)
  if (fenceMatch) return fenceMatch[1]
  return trimmed
}

function resolveAllowedSlotName(rawName, allowedSet) {
  const trimmed = String(rawName || '').trim().replace(/^["'`]+|["'`]+$/g, '')
  if (!trimmed) return ''
  if (allowedSet.size === 0 || allowedSet.has(trimmed)) return trimmed
  const cleanRel = trimmed.replace(/^\.?[\\/]+/, '')
  if (allowedSet.has(cleanRel)) return cleanRel
  const flatCandidate = cleanRel.replace(/[\\/]+/g, '__')
  if (allowedSet.has(flatCandidate)) return flatCandidate
  const bySuffix = [...allowedSet].find(
    a => a === cleanRel || cleanRel.endsWith(`/${a}`) || a.endsWith(`__${flatCandidate}`)
  )
  if (bySuffix) return bySuffix
  const base = cleanRel.split(/[\\/]/).pop()
  if (base) {
    const baseMatches = [...allowedSet].filter(a => a === base || a.endsWith(`__${base}`))
    if (baseMatches.length === 1) return baseMatches[0]
  }
  return trimmed
}

function extractChangesFromReply(replyText, allowedNames = []) {
  const text = String(replyText || '')
  const allowedSet = new Set(Array.isArray(allowedNames) ? allowedNames : [])
  const changeMap = new Map()
  let cleanedSummary = text

  // 1) Primary explicit tag: <dot_edit name="filename">...</dot_edit> (supports quoted or unquoted attributes)
  const tagRe = /<dot_edit\s+(?:name|path|file)=(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>([\s\S]*?)<\/dot_edit>/gi
  for (const m of text.matchAll(tagRe)) {
    const rawName = (m[1] || m[2] || m[3] || '').trim()
    const targetName = resolveAllowedSlotName(rawName, allowedSet)
    if (allowedSet.size === 0 || allowedSet.has(targetName)) {
      let body = stripOuterFence(m[4])
      if (body && !body.endsWith('\n')) body += '\n'
      changeMap.set(targetName, body)
    }
  }

  if (changeMap.size > 0) {
    cleanedSummary = cleanedSummary.replace(tagRe, (_full, q1, q2, q3) => {
      const label = String(q1 || q2 || q3 || '').trim()
      return `\n> 已输出修改快照：\`${label}\`\n`
    }).trim()
  }

  // 2) Fallback: fenced code block explicitly labeled with allowed filename (`### File: a.js`, ```js file=a.js, ```js:a.js, or ```js a.js)
  if (changeMap.size === 0 && allowedSet.size > 0) {
    for (const allowedName of allowedSet) {
      const variants = [allowedName]
      if (allowedName.includes('__')) variants.push(allowedName.replace(/__/g, '/'))
      for (const variant of variants) {
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const blockRe = new RegExp(
          `(?:###?\\s*(?:File|文件)?\\s*[:：]?\\s*\`?${escaped}\`?\\s*\\r?\\n\\s*\`\`\`[^\\n]*\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\`|\`\`\`[A-Za-z0-9_-]*(?:[:\\s]+|(?:[^\\n]*(?:file|name|path|title)\\s*[=:]\\s*))["'\`]?${escaped}["'\`]?[^\\n]*\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\`)`,
          'i'
        )
        const hit = text.match(blockRe)
        if (hit) {
          let body = (hit[1] !== undefined ? hit[1] : hit[2]) || ''
          if (body && !body.endsWith('\n')) body += '\n'
          changeMap.set(allowedName, body)
          break
        }
      }
    }
  }

  const changes = [...changeMap.entries()].map(([name, content]) => ({ name, content }))
  return { changes, cleanedSummary }
}

function findSubsequenceIndex(lines, needle, startHint = 0) {
  if (needle.length === 0) return Math.max(0, Math.min(lines.length, startHint))
  const clampHint = Math.max(0, Math.min(lines.length - needle.length, startHint))
  const matchesAt = (pos, trimWs) => {
    if (pos < 0 || pos + needle.length > lines.length) return false
    for (let i = 0; i < needle.length; i++) {
      const a = trimWs ? lines[pos + i].trimEnd() : lines[pos + i]
      const b = trimWs ? needle[i].trimEnd() : needle[i]
      if (a !== b) return false
    }
    return true
  }
  for (const trimWs of [false, true]) {
    if (matchesAt(clampHint, trimWs)) return clampHint
    for (let delta = 1; delta <= lines.length; delta++) {
      if (matchesAt(clampHint - delta, trimWs)) return clampHint - delta
      if (matchesAt(clampHint + delta, trimWs)) return clampHint + delta
    }
  }
  return -1
}

/**
 * Apply either a Unified Diff (`--- a/foo` / `+++ b/foo`) or Codex `*** Begin Patch`
 * (`*** Update File:` / `*** Add File:`) onto in-memory input snapshots to produce `{ name, content }` changes.
 */
function applyPatchToSnapshots(patchText, inputFiles = [], allowedNames = []) {
  const raw = String(patchText || '').replace(/\r\n/g, '\n')
  if (!raw.trim()) return []
  const allowedSet = new Set(Array.isArray(allowedNames) ? allowedNames : [])
  const snapMap = new Map()
  for (const f of Array.isArray(inputFiles) ? inputFiles : []) {
    if (f && typeof f.name === 'string') snapMap.set(f.name, String(f.content || '').replace(/\r\n/g, '\n'))
  }
  const outMap = new Map()

  // Branch A: Codex `*** Begin Patch` / `*** Update File:` / `*** Add File:`
  if (/^\*\*\* (?:Begin Patch|Update File:|Add File:)/m.test(raw)) {
    const lines = raw.split('\n')
    let i = 0
    while (i < lines.length) {
      const hdr = lines[i].match(/^\*\*\* (Add|Update) File:\s*(.+)$/)
      if (!hdr) {
        i++
        continue
      }
      const op = hdr[1]
      const targetSlot = resolveAllowedSlotName(hdr[2].trim(), allowedSet)
      i++
      const bodyLines = []
      while (i < lines.length && !/^\*\*\* (?:Add|Update|Delete) File:|^\*\*\* End Patch/.test(lines[i])) {
        bodyLines.push(lines[i])
        i++
      }
      if (allowedSet.size > 0 && !allowedSet.has(targetSlot)) continue

      if (op === 'Add') {
        const added = bodyLines
          .filter(l => l.startsWith('+'))
          .map(l => l.slice(1))
        outMap.set(targetSlot, added.join('\n') + '\n')
      } else {
        const baseText = outMap.has(targetSlot) ? outMap.get(targetSlot) : (snapMap.get(targetSlot) || '')
        const workLines = baseText ? baseText.replace(/\n$/, '').split('\n') : []
        let cursor = 0
        let chunk = []
        const flushChunk = () => {
          if (chunk.length === 0) return
          const oldSeq = []
          const newSeq = []
          for (const cl of chunk) {
            if (cl.startsWith('-')) oldSeq.push(cl.slice(1))
            else if (cl.startsWith('+')) newSeq.push(cl.slice(1))
            else if (cl.startsWith(' ')) {
              oldSeq.push(cl.slice(1))
              newSeq.push(cl.slice(1))
            }
          }
          const idx = findSubsequenceIndex(workLines, oldSeq, cursor)
          if (idx !== -1) {
            workLines.splice(idx, oldSeq.length, ...newSeq)
            cursor = idx + newSeq.length
          }
          chunk = []
        }
        for (const bl of bodyLines) {
          if (bl.startsWith('@@')) {
            flushChunk()
          } else if (bl.startsWith('+') || bl.startsWith('-') || bl.startsWith(' ')) {
            chunk.push(bl)
          }
        }
        flushChunk()
        outMap.set(targetSlot, workLines.join('\n') + '\n')
      }
    }
    return [...outMap.entries()].map(([name, content]) => ({ name, content }))
  }

  // Branch B: Standard Unified Diff (`--- a/...` + `+++ b/...` + `@@ -l,s +l,s @@`)
  const fileHeaderRe = /^---\s+([^\t\n]+).*?\n\+\+\+\s+([^\t\n]+).*$/gm
  const headers = [...raw.matchAll(fileHeaderRe)]
  for (let hIdx = 0; hIdx < headers.length; hIdx++) {
    const h = headers[hIdx]
    const plusRaw = h[2].trim().replace(/^b\//, '')
    if (plusRaw === '/dev/null') continue
    const targetSlot = resolveAllowedSlotName(plusRaw, allowedSet)
    if (allowedSet.size > 0 && !allowedSet.has(targetSlot)) continue

    const sectionStart = h.index + h[0].length
    const sectionEnd = hIdx + 1 < headers.length ? headers[hIdx + 1].index : raw.length
    const section = raw.slice(sectionStart, sectionEnd)

    const baseText = outMap.has(targetSlot) ? outMap.get(targetSlot) : (snapMap.get(targetSlot) || '')
    const workLines = baseText ? baseText.replace(/\n$/, '').split('\n') : []

    const hunkRe = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@[^\n]*$/gm
    const hunks = [...section.matchAll(hunkRe)]
    if (hunks.length === 0) continue

    let offset = 0
    let appliedAll = true
    for (let k = 0; k < hunks.length; k++) {
      const hk = hunks[k]
      const oldStart = Math.max(0, Number(hk[1]) - 1)
      const hStart = hk.index + hk[0].length + 1
      const hEnd = k + 1 < hunks.length ? hunks[k + 1].index : section.length
      const hLines = section.slice(hStart, hEnd).replace(/\n$/, '').split('\n')

      const oldSeq = []
      const newSeq = []
      for (const hl of hLines) {
        if (!hl && oldSeq.length === 0 && newSeq.length === 0) continue
        if (hl.startsWith('\\ No newline')) continue
        if (hl.startsWith('-')) oldSeq.push(hl.slice(1))
        else if (hl.startsWith('+')) newSeq.push(hl.slice(1))
        else if (hl.startsWith(' ')) {
          oldSeq.push(hl.slice(1))
          newSeq.push(hl.slice(1))
        }
      }

      if (oldSeq.length === 0 && workLines.length === 0) {
        workLines.push(...newSeq)
      } else {
        const idx = findSubsequenceIndex(workLines, oldSeq, oldStart + offset)
        if (idx === -1) {
          appliedAll = false
          break
        }
        workLines.splice(idx, oldSeq.length, ...newSeq)
        offset = idx + newSeq.length - (oldStart + oldSeq.length)
      }
    }

    if (appliedAll) {
      outMap.set(targetSlot, workLines.join('\n') + '\n')
    }
  }

  return [...outMap.entries()].map(([name, content]) => ({ name, content }))
}

function buildWriteInstruction(editableNames = []) {
  if (!Array.isArray(editableNames) || editableNames.length === 0) return ''
  return [
    '',
    '[File Output Contract for Local dot_apply]',
    `When proposing code edits to authorized editable files (${editableNames.join(', ')}), output each modified file's COMPLETE updated content wrapped in:`,
    '<dot_edit name="EXACT_FILENAME">',
    '...complete replacement file content (no omitted lines)...',
    '</dot_edit>',
    'Only include files that actually changed.',
  ].join('\n')
}

function formatFilesBlock(files = []) {
  if (!Array.isArray(files) || files.length === 0) return ''
  const parts = ['[Workspace File Snapshots]']
  for (const f of files) {
    parts.push(`=== FILE: ${f.name} ===\n${f.content}`)
  }
  return parts.join('\n\n')
}

class CalpicoClient {
  constructor({
    accountManager,
    baseUrl = CALPICO_BASE_URL,
    fetchImpl = globalThis.fetch,
    pollIntervalMs = 2200,
    settleMs = 6500,
    inlineCharLimit = 22000,
  } = {}) {
    this.isCalpicoNative = true
    this.accountManager = accountManager
    this.baseUrl = String(baseUrl || CALPICO_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
    this.pollIntervalMs = pollIntervalMs
    this.settleMs = settleMs
    this.inlineCharLimit = inlineCharLimit
    this.accountLocks = new Map()
    this.uncleanRoomAt = new Map()
  }

  _headers(account, extra = {}) {
    const h = {
      Accept: 'application/json',
      Authorization: `Bearer ${account.accessToken}`,
      'User-Agent': 'Dot-Stack/2.0',
      ...extra,
    }
    if (account.accountId) h['chatgpt-account-id'] = account.accountId
    return h
  }

  async _fetchJson(account, method, urlPath, { body = undefined, timeoutMs = 20000, signal } = {}) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(new Error(`Calpico ${method} ${urlPath} timed out`)), timeoutMs)
    const onParentAbort = () => ctl.abort(signal.reason || new Error('Job cancelled'))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        const err = new Error('Job cancelled')
        err.code = 'ABORT_ERR'
        throw err
      }
      signal.addEventListener('abort', onParentAbort, { once: true })
    }
    try {
      const headers = this._headers(
        account,
        body !== undefined ? { 'Content-Type': 'application/json' } : {}
      )
      const res = await this.fetchImpl(`${this.baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        const err = new Error(`Calpico ${method} ${urlPath} -> HTTP ${res.status}${errText ? ': ' + errText.slice(0, 180) : ''}`)
        err.statusCode = res.status
        throw err
      }
      return await res.json()
    } catch (err) {
      if (signal?.aborted) {
        const abortErr = new Error('Job cancelled')
        abortErr.code = 'ABORT_ERR'
        throw abortErr
      }
      throw err
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
    }
  }

  async _ensureIdentityAndRoom(account, { forceRefreshRoom = false, signal } = {}) {
    let userId = account.userId
    if (!userId || !userId.startsWith('user-')) {
      const me = await this._fetchJson(account, 'GET', '/me', { signal })
      userId = String(me?.id || userId || '').trim()
      this.accountManager.updateAccountMeta(account.id, {
        userId,
        email: me?.email || account.email,
        name: me?.name || account.name,
      })
    }

    let roomId = !forceRefreshRoom ? account.roomId : null
    if (!roomId) {
      const data = await this._fetchJson(account, 'GET', '/messaging/rooms', { signal })
      const rooms = Array.isArray(data?.items) ? data.items : []
      const dotRoom =
        rooms.find(r => String(r?.name || '').toLowerCase() === 'dot') ||
        rooms.find(r => r?.type === 'DM') ||
        rooms[0]
      if (!dotRoom || !dotRoom.id) {
        throw new Error(`当前账号 (${account.email || account.id}) 未找到可用的 Dot 房间，请先在 ChatGPT 客户端初始化 Dot`)
      }
      roomId = dotRoom.id
      this.accountManager.updateAccountMeta(account.id, { roomId })
    }

    return { userId, roomId }
  }

  async _uploadRoomAttachment(account, roomId, fileName, content, { signal } = {}) {
    if (typeof FormData === 'undefined' || typeof Blob === 'undefined') return null
    const form = new FormData()
    form.append('file', new Blob([content], { type: 'text/plain;charset=utf-8' }), fileName)

    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(new Error('File upload timed out')), 60000)
    const onParentAbort = () => ctl.abort()
    if (signal) signal.addEventListener('abort', onParentAbort, { once: true })
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/messaging/rooms/${roomId}/files`, {
        method: 'POST',
        headers: this._headers(account),
        body: form,
        signal: ctl.signal,
      })
      if (!res.ok) return null
      const data = await res.json().catch(() => null)
      const fileId = data?.file_id || data?.id || data?.file?.file_id || data?.file?.id || null
      return fileId ? String(fileId) : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
    }
  }

  async _downloadReplyAttachments(account, roomId, rawAttachments = [], {
    inputFiles = [],
    editableNames = [],
    editMode = false,
    signal,
    onEvent,
  } = {}) {
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
      return { changes: [], summaryBlocks: [], attachmentMeta: [] }
    }

    const BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|mp4|mov|webm|mp3|wav|m4a|ogg|pdf|zip|tar|gz|7z|woff2?|ttf)$/i
    const BINARY_MIME_RE = /^(image|video|audio)\/|application\/(pdf|zip|x-tar|gzip|octet-stream)/i
    const allowedSet = new Set(Array.isArray(editableNames) ? editableNames : [])

    const seenKeys = new Set()
    const changeMap = new Map()
    const summaryBlocks = []
    const attachmentMeta = []

    for (const att of rawAttachments) {
      if (!att || typeof att !== 'object') continue
      const fileObj = att.file && typeof att.file === 'object' ? att.file : att
      const fileId = String(att.file_id || fileObj.file_id || fileObj.id || '').trim()
      const fileName = String(fileObj.name || att.name || fileId || 'attachment.txt').trim()
      const mime = String(fileObj.mime_type || att.mime_type || '').trim().toLowerCase()
      let downloadUrl = String(fileObj.download_url || att.download_url || '').trim()

      const dedupKey = fileId || downloadUrl || fileName
      if (!dedupKey || seenKeys.has(dedupKey)) continue
      seenKeys.add(dedupKey)

      if (BINARY_EXT_RE.test(fileName) || (mime && BINARY_MIME_RE.test(mime) && !/\.(js|mjs|cjs|ts|tsx|jsx|py|md|txt|json|html|css|patch|diff|sh|yaml|yml)$/i.test(fileName))) {
        attachmentMeta.push({ name: fileName, mime: mime || 'binary', downloaded: false })
        continue
      }

      if (!downloadUrl && fileId) {
        const metaRes = await this._fetchJson(
          account,
          'GET',
          `/messaging/rooms/${roomId}/files/${encodeURIComponent(fileId)}`,
          { timeoutMs: 15000, signal }
        ).catch(() => null)
        downloadUrl = String(metaRes?.download_url || metaRes?.file?.download_url || '').trim()
      }
      if (!downloadUrl) continue

      const fullUrl = downloadUrl.startsWith('http://') || downloadUrl.startsWith('https://')
        ? downloadUrl
        : `${this.baseUrl}${downloadUrl.startsWith('/') ? '' : '/'}${downloadUrl}`
      // Pre-signed external storage URLs (e.g. Azure Blob SAS `*.oaiusercontent.com`) MUST NOT carry Bearer Authorization headers!
      const isSameOrigin = fullUrl.startsWith(this.baseUrl)
      const dlCtl = new AbortController()
      const dlTimer = setTimeout(() => dlCtl.abort(new Error('Attachment download timed out')), 30000)
      const onParentAbort = () => dlCtl.abort()
      if (signal) signal.addEventListener('abort', onParentAbort, { once: true })

      let textContent = null
      try {
        onEvent?.({ type: 'progress', text: `正在拉取 Dot 回传的房间文件附件 (${fileName})…` })
        const res = await this.fetchImpl(fullUrl, {
          method: 'GET',
          headers: isSameOrigin ? this._headers(account) : { Accept: '*/*', 'User-Agent': 'Dot-Stack/2.0' },
          signal: dlCtl.signal,
        })
        if (!res.ok) continue
        const ab = await res.arrayBuffer()
        if (ab.byteLength > 2 * 1024 * 1024) continue
        const buf = Buffer.from(ab)
        if (buf.includes(0)) {
          attachmentMeta.push({ name: fileName, mime: mime || 'binary', bytes: buf.length, downloaded: false })
          continue
        }
        textContent = buf.toString('utf8')
      } catch {
        continue
      } finally {
        clearTimeout(dlTimer)
        if (signal) signal.removeEventListener('abort', onParentAbort)
      }

      if (textContent === null) continue
      attachmentMeta.push({ name: fileName, mime: mime || 'text/plain', bytes: Buffer.byteLength(textContent), downloaded: true })

      const isPatchFile =
        /\.(patch|diff)$/i.test(fileName) ||
        /^(?:---\s+\S+.*?\r?\n\+\+\+\s+\S+|\*\*\* (?:Begin Patch|Update File:|Add File:))/m.test(textContent)

      // 1) `<dot_edit>` tags embedded inside an attached text file
      if (/<dot_edit\b/i.test(textContent)) {
        const extracted = extractChangesFromReply(textContent, editableNames)
        for (const ch of extracted.changes) changeMap.set(ch.name, ch.content)
        summaryBlocks.push(`> 已从房间附件 \`${fileName}\` 提取 ${extracted.changes.length} 个代码修改快照`)
        continue
      }

      // 2) Unified Diff or Codex `*** Begin Patch` attachment
      if (isPatchFile && editMode) {
        const patched = applyPatchToSnapshots(textContent, inputFiles, editableNames)
        if (patched.length > 0) {
          for (const ch of patched) changeMap.set(ch.name, ch.content)
          summaryBlocks.push(`> 已解析并合入房间补丁附件 \`${fileName}\`（共 ${patched.length} 个文件）`)
          continue
        }
      }

      // 3) Direct full-file attachment matching an authorized editable file (e.g. `chapters.mjs`)
      const targetSlot = resolveAllowedSlotName(fileName, allowedSet)
      if (editMode && (allowedSet.size === 0 || allowedSet.has(targetSlot)) && !isPatchFile) {
        const normBody = textContent.endsWith('\n') ? textContent : textContent + '\n'
        changeMap.set(targetSlot, normBody)
        summaryBlocks.push(`> 已拉取房间代码文件附件 \`${fileName}\` → \`${targetSlot}\``)
        continue
      }

      // 4) Read-only report / markdown / fallback patch text attachment
      summaryBlocks.push(`### [Room Attachment: ${fileName}]\n\n${textContent.trim()}`)
    }

    return {
      changes: [...changeMap.entries()].map(([name, content]) => ({ name, content })),
      summaryBlocks,
      attachmentMeta,
    }
  }

  async _withAccountRoomLock(accountId, fn, signal, onQueued) {
    if (signal?.aborted) {
      const err = new Error('Job cancelled')
      err.code = 'ABORT_ERR'
      throw err
    }
    const hasActiveLock = this.accountLocks.has(accountId)
    const prev = this.accountLocks.get(accountId) || Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const chained = prev.then(() => gate, () => gate)
    this.accountLocks.set(accountId, chained)

    if (hasActiveLock) {
      onQueued?.()
    }

    await new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        release()
        const err = new Error('Job cancelled')
        err.code = 'ABORT_ERR'
        reject(err)
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      prev.then(
        () => {
          if (settled) return
          settled = true
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve()
        },
        () => {
          if (settled) return
          settled = true
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve()
        }
      )
    })

    try {
      return await fn()
    } finally {
      release()
      if (this.accountLocks.get(accountId) === chained) {
        this.accountLocks.delete(accountId)
      }
    }
  }

  async checkHealth() {
    const active = this.accountManager ? this.accountManager.getActiveAccount() : null
    if (!active) {
      return {
        ok: false,
        statusCode: 401,
        error: '未检测到登录账号（请登录 Codex 或在 Web 面板导入账号）',
      }
    }
    const now = Date.now()
    if (active.expires && Number(active.expires) > 0 && Number(active.expires) <= now) {
      return {
        ok: false,
        statusCode: 401,
        error: `账号 ${active.email || active.id} 登录凭据已过期`,
      }
    }
    return {
      ok: true,
      statusCode: 200,
      details: {
        ok: true,
        provider: 'calpico-native',
        channel: 'chatgpt_messaging',
        account: active.email || active.id,
        plan: active.plan || 'plus',
        roomId: active.roomId || null,
        upstream: {
          connected: true,
          source: active.source || 'codex-cli',
        },
      },
    }
  }

  async getModels() {
    return ['gpt-6.3-astra']
  }

  async delegateStream(payload, {
    signal,
    jobTimeoutMs = 900000,
    idleTimeoutMs = 600000,
    onEvent,
  } = {}) {
    const account = this.accountManager ? this.accountManager.getActiveAccount() : null
    if (!account) {
      const err = new Error('未检测到可用 ChatGPT / Codex 账号，请在 Web 面板「账号」页同步或导入凭据')
      err.statusCode = 401
      throw err
    }
    if (account.expires && Number(account.expires) > 0 && Number(account.expires) <= Date.now()) {
      const err = new Error(`当前账号 (${account.email || account.id}) Token 已过期，请刷新或切换账号`)
      err.statusCode = 401
      throw err
    }

    return this._withAccountRoomLock(
      account.id,
      () => this._executeInRoom(account, payload, { signal, jobTimeoutMs, idleTimeoutMs, onEvent }),
      signal,
      () => onEvent?.({ type: 'progress', text: `同账号 (${account.email || 'dot'}) 房间前序任务执行中，排队等待防串台…` })
    )
  }

  async _executeInRoom(account, payload, { signal, jobTimeoutMs, idleTimeoutMs, onEvent }) {
    const requestedCount = payload.count !== undefined && payload.count !== null ? Number(payload.count) : 2
    const count = Math.max(0, Math.min(6, Number.isFinite(requestedCount) ? Math.trunc(requestedCount) : 2))
    const rawPrompt = String(payload.prompt || '').trim()
    const files = Array.isArray(payload.files) ? payload.files : []
    const editMode = payload.mode === 'workspace_write' && files.length > 0
    const editableNames = Array.isArray(payload.editableNames) && payload.editableNames.length > 0
      ? payload.editableNames
      : files.map(f => f.name)

    let { userId, roomId } = await this._ensureIdentityAndRoom(account, { signal })

    // Encode exact `!` gateway header per Dot's router instruction
    const cmd = buildDotCommandHeader({
      count,
      effort: payload.effort || 'persistent',
      newSession: Boolean(payload.newSession),
      rawPrompt,
    })

    const requestId = crypto.randomUUID()
    const writeContract = editMode ? buildWriteInstruction(editableNames) : ''
    const filesText = formatFilesBlock(files)
    const coreBody = `${cmd.body}${writeContract}`
    let messageText = cmd.header ? `${cmd.header} ${coreBody}` : coreBody
    const attachmentIds = []

    if (filesText) {
      if ((messageText.length + filesText.length + 4) <= this.inlineCharLimit) {
        messageText = `${messageText}\n\n${filesText}`
      } else {
        const attachmentName = `workspace_${requestId.slice(0, 8)}.txt`
        onEvent?.({ type: 'progress', text: `工作区上下文较大 (${(Buffer.byteLength(filesText) / 1024).toFixed(1)} KB)，正在作为房间附件 (${attachmentName}) 上传…` })
        const fileId = await this._uploadRoomAttachment(account, roomId, attachmentName, filesText, { signal })
        if (fileId) {
          attachmentIds.push(fileId)
          messageText = `${messageText}\n\n(Refer ONLY to the newly attached ${attachmentName} snapshot for current workspace file contents.)`
        } else {
          const remain = Math.max(2000, 30000 - messageText.length)
          messageText = `${messageText}\n\n${filesText.slice(0, remain)}`
        }
      }
    }

    const listMessages = async (rId, limit = 14) => {
      const d = await this._fetchJson(account, 'GET', `/messaging/rooms/${rId}/messages?limit=${limit}`, { signal })
      return Array.isArray(d?.items) ? d.items : []
    }

    // If a prior job on this room exited via timeout/cancel/error recently, drain any trailing orphan bubble first
    const lastUnclean = this.uncleanRoomAt.get(roomId) || 0
    if (lastUnclean > 0 && Date.now() - lastUnclean < 90000) {
      const quietTargetMs = Math.max(this.settleMs, 8000)
      const drainDeadline = Date.now() + 25000
      while (Date.now() < drainDeadline) {
        const probe = await listMessages(roomId, 4).catch(() => [])
        const latestDot = probe
          .filter(m => m && m.account_user_id !== userId)
          .map(m => Date.parse(m.created_at || '') || 0)
          .reduce((a, b) => Math.max(a, b), 0)
        if (!latestDot || Date.now() - latestDot >= quietTargetMs) break
        onEvent?.({ type: 'progress', text: '等待房间上一轮残余回复落定（防跨任务串台）…' })
        await sleep(this.pollIntervalMs, signal)
      }
      this.uncleanRoomAt.delete(roomId)
    }

    let beforeItems
    try {
      beforeItems = await listMessages(roomId, 8)
    } catch (err) {
      if (err?.statusCode === 404 || err?.statusCode === 403) {
        const refreshed = await this._ensureIdentityAndRoom(account, { forceRefreshRoom: true, signal })
        userId = refreshed.userId
        roomId = refreshed.roomId
        beforeItems = await listMessages(roomId, 8)
      } else {
        throw err
      }
    }

    const seenIds = new Set(beforeItems.map(m => m.id).filter(Boolean))
    const baselineTs = beforeItems.reduce((max, m) => {
      const t = String(m?.created_at || '')
      return t > max ? t : max
    }, '1970-01-01T00:00:00Z')

    const postBody = {
      content: {
        text: messageText,
        ...(attachmentIds.length > 0 ? { attachments: attachmentIds.map(id => ({ type: 'file', file_id: id })) } : {}),
      },
      request_id: requestId,
      idempotency_token: requestId,
      timezone_offset_min: new Date().getTimezoneOffset(),
      used_dictation: false,
    }

    // Large CalpicoFile attachments can take 20–45s for server-side publication during POST /messages.
    // Use a 90s timeout AND reconcile via `request_id` if POST times out after the server already accepted the message,
    // so we NEVER release the room mutex while an accepted turn is running in the cloud!
    let sentMsg = null
    try {
      sentMsg = await this._fetchJson(account, 'POST', `/messaging/rooms/${roomId}/messages`, {
        body: postBody,
        timeoutMs: 90000,
        signal,
      })
    } catch (postErr) {
      if (postErr?.code === 'ABORT_ERR') throw postErr
      const recentAfterErr = await listMessages(roomId, 10).catch(() => [])
      const matchedInRoom = recentAfterErr.find(m => m && m.request_id === requestId)
      if (matchedInRoom) {
        sentMsg = matchedInRoom
      } else {
        throw postErr
      }
    }
    if (sentMsg?.id) seenIds.add(sentMsg.id)
    const sentTs = String(sentMsg?.created_at || baselineTs)

    const modeDesc = !cmd.isSubagentMode
      ? '普通直聊（不开启子代理）'
      : cmd.isModeB
      ? `${cmd.header} · ${cmd.count} 独立主力 (${cmd.effort})`
      : `${cmd.header} · 1 主力(${cmd.effort}) + 1 陪跑${cmd.forceNew ? ' · 新会话' : ' · 续聊主代理'}`

    onEvent?.({
      type: 'progress',
      text: `已投递至 Dot 原生房间 (${account.email || 'active'} · ${modeDesc})`,
    })

    const startedAt = Date.now()
    let lastActivityAt = startedAt
    let lastSubstantiveAt = 0
    let sawPhase1Ack = !cmd.isSubagentMode
    let expectedSections = !cmd.isSubagentMode ? 1 : (cmd.isModeB ? cmd.count : 1)
    let sawExplicitRefusal = false
    let observedSessionMode = null
    let observedModeA = !cmd.isModeB && cmd.isSubagentMode
    const trackedAgents = new Map()
    const substantiveParts = []
    const replyAttachments = []
    let lastMidRunNote = null
    let warnedComputerUse = false

    const hardLimitMs = Math.max(10000, Number(jobTimeoutMs) || 900000)
    const idleLimitMs = Math.max(8000, Number(idleTimeoutMs) || 600000)

    try {
      while (true) {
        const now = Date.now()
        if (now - startedAt > hardLimitMs) {
          const err = new Error(`Job exceeded hard timeout of ${Math.round(hardLimitMs / 1000)}s`)
          err.code = 'HARD_TIMEOUT'
          throw err
        }
        if (now - lastActivityAt > idleLimitMs) {
          const err = new Error(`Job stalled: no Dot room reply for ${Math.round(idleLimitMs / 1000)}s`)
          err.code = 'IDLE_TIMEOUT'
          throw err
        }

        await sleep(this.pollIntervalMs, signal)

        let items
        try {
          items = await listMessages(roomId, 16)
        } catch (pollErr) {
          if (pollErr?.code === 'ABORT_ERR') throw pollErr
          continue
        }

        items.sort((a, b) => String(a?.created_at || '').localeCompare(String(b?.created_at || '')))

        for (const m of items) {
          if (!m || !m.id || seenIds.has(m.id)) continue
          const createdAt = String(m.created_at || '')
          // Strict lower-bound timestamp filter: no reply can ever be older than our own sentMsg!
          if (sentMsg?.created_at) {
            if (createdAt < sentTs) continue
          } else if (createdAt <= baselineTs) {
            continue
          }
          seenIds.add(m.id)

          if (m.account_user_id === userId) continue

          lastActivityAt = Date.now()
          const text = String(m.content?.text || '').trim()
          const msgAttachments = Array.isArray(m.content?.attachments) ? m.content.attachments : []
          const hasAttachments = msgAttachments.length > 0
          if (!text && !hasAttachments && !m.elicitation) continue

          // Phase 1 Subagent Ack ("会话模式：... 已开启子代理数量：N ...")
          const ack = text ? parseSubagentAck(text) : null
          if (ack && !hasAttachments) {
            sawPhase1Ack = true
            observedSessionMode = ack.sessionMode || observedSessionMode
            if (ack.isModeA) {
              observedModeA = true
              expectedSections = 1
            } else if (cmd.isModeB && ack.count >= 2) {
              expectedSections = ack.count
            }
            onEvent?.({
              type: 'progress',
              text: `Dot 已拉起 ${ack.count || cmd.count} 个子代理${ack.sessionMode ? `（${ack.sessionMode}）` : ''}`,
            })
            for (const ag of ack.agents) {
              trackedAgents.set(ag.id, ag)
              onEvent?.({ type: 'agent', agent: ag })
            }
            continue
          }

          if (isComputerUsePrompt(m) && !warnedComputerUse) {
            warnedComputerUse = true
            onEvent?.({
              type: 'progress',
              text: '⚠️ Dot 正在请求桌面 Computer Use 操作确认，请在 ChatGPT 客户端确认或按 Esc',
            })
          }

          if (cmd.isSubagentMode && !sawPhase1Ack) {
            const isDirectBody = hasAttachments || isDirectSubstantiveDeliverable(text)
            const isRefusal = isExplicitSubagentRefusal(text)
            if (isDirectBody) {
              sawPhase1Ack = true
              if (countDistinctSubagentSections(text) === 0) {
                observedModeA = true
              }
            } else if (isRefusal) {
              sawExplicitRefusal = true
              sawPhase1Ack = true
            } else {
              onEvent?.({
                type: 'progress',
                text: `Dot 准备中：${text.replace(/\s+/g, ' ').slice(0, 180)}`,
              })
              continue
            }
          }

          // Post-Ack mid-run narration guard (never skip if message carries file attachments!)
          if (cmd.isSubagentMode && sawPhase1Ack && !hasAttachments && substantiveParts.length === 0 && replyAttachments.length === 0 && isPostAckMidRunCommentary(text, { editMode })) {
            lastMidRunNote = { text, at: Date.now() }
            onEvent?.({
              type: 'progress',
              text: `Dot 执行中：${text.replace(/\s+/g, ' ').slice(0, 180)}`,
            })
            continue
          }

          if (hasAttachments) {
            replyAttachments.push(...msgAttachments)
          }
          if (text) {
            substantiveParts.push(text)
          }
          lastSubstantiveAt = Date.now()
        }

        const hasSubstantiveOrAttachments = substantiveParts.length > 0 || replyAttachments.length > 0

        if (!hasSubstantiveOrAttachments && lastMidRunNote && sawPhase1Ack) {
          const midFallbackMs = this.settleMs >= 1000
            ? Math.max(this.settleMs * 6, 35000)
            : this.settleMs * 3
          if (Date.now() - lastMidRunNote.at >= midFallbackMs) {
            substantiveParts.push(lastMidRunNote.text)
            break
          }
        }

        if (hasSubstantiveOrAttachments && sawPhase1Ack) {
          const joinedSoFar = substantiveParts.join('\n\n')
          const seenSections = countDistinctSubagentSections(joinedSoFar)
          const quietElapsed = Date.now() - lastSubstantiveAt

          if (cmd.isSubagentMode && !sawExplicitRefusal && !observedModeA && cmd.isModeB) {
            const fallbackLongQuiet = Math.max(this.settleMs * 16, 45000)
            if (seenSections >= expectedSections && quietElapsed >= this.settleMs) {
              break
            }
            if (quietElapsed >= fallbackLongQuiet) {
              break
            }
          } else {
            if (quietElapsed >= this.settleMs) {
              break
            }
          }
        }
      }
    } catch (waitErr) {
      // Mark room unclean so the next queued job drains any late orphan bubbles before starting
      this.uncleanRoomAt.set(roomId, Date.now())
      throw waitErr
    }

    // Download and merge any file/patch attachments Dot posted back into the room
    const downloadedAtts = replyAttachments.length > 0
      ? await this._downloadReplyAttachments(account, roomId, replyAttachments, {
          inputFiles: files,
          editableNames,
          editMode,
          signal,
          onEvent,
        })
      : { changes: [], summaryBlocks: [], attachmentMeta: [] }

    const rawJoined = [...substantiveParts, ...downloadedAtts.summaryBlocks].join('\n\n').trim()
    if (!rawJoined && downloadedAtts.changes.length === 0) {
      throw new Error('Dot 房间未返回有效内容')
    }

    const finalAgents = []
    if (trackedAgents.size > 0) {
      for (const ag of trackedAgents.values()) {
        const doneAg = { ...ag, status: 'completed' }
        finalAgents.push(doneAg)
        onEvent?.({ type: 'agent', agent: doneAg })
      }
    } else if (cmd.isSubagentMode) {
      const n = cmd.isModeB ? cmd.count : 1
      for (let i = 1; i <= n; i++) {
        const doneAg = {
          id: `calpico_sub_${i}`,
          path: `/root/subagent_${i}`,
          role: cmd.isModeB ? `独立任务 ${i}` : '主任务',
          status: 'completed',
          model: 'gpt-6.3-astra',
          effort: cmd.effort,
        }
        finalAgents.push(doneAg)
        onEvent?.({ type: 'agent', agent: doneAg })
      }
    }

    // For Mode A (1 main + 1 Low companion), Dot's Phase 2 starts with `---\n<main verbatim output>` without `### 子代理 1`
    const normalizedBody = (!cmd.isModeB && cmd.isSubagentMode)
      ? stripLeadingPhase2Rule(rawJoined)
      : rawJoined

    const inlineExtracted = editMode
      ? extractChangesFromReply(normalizedBody, editableNames)
      : { changes: [], cleanedSummary: normalizedBody }

    const mergedChangeMap = new Map()
    for (const ch of downloadedAtts.changes) mergedChangeMap.set(ch.name, ch.content)
    for (const ch of inlineExtracted.changes) mergedChangeMap.set(ch.name, ch.content)
    const changes = [...mergedChangeMap.entries()].map(([name, content]) => ({ name, content }))
    const cleanedSummary = inlineExtracted.cleanedSummary || normalizedBody || '已通过房间附件返回代码变更。'

    const mainAgent = finalAgents.find(a => !a.companion) || finalAgents[0] || null
    const reportedModel = mainAgent?.model || payload.model || 'gpt-6.3-astra'
    const reportedEffort = !cmd.isSubagentMode
      ? 'direct'
      : (mainAgent?.effort || cmd.effort || 'persistent')

    // Pre-build clean Mode A single-main reply card so UI doesn't display an empty companion card
    let modeAReplies = null
    if (cmd.isSubagentMode && (observedModeA || !cmd.isModeB) && !/(?:^|\n)\s*#{2,4}[ \t]*子代理[ \t]*[1-6]/i.test(cleanedSummary)) {
      modeAReplies = [
        {
          role: mainAgent?.role || '主任务',
          content: cleanedSummary || normalizedBody,
          agent_id: mainAgent?.id || 'calpico_sub_1',
          path: mainAgent?.path || '/root/主任务',
          status: 'completed',
          model: reportedModel,
          effort: reportedEffort,
          duration_ms: null,
        },
      ]
    }

    this.accountManager?.refreshQuota(account.id).catch(() => {})

    return {
      summary: cleanedSummary || normalizedBody,
      ...(modeAReplies ? { subagent_replies: modeAReplies, consolidated_summary: cleanedSummary || normalizedBody } : {}),
      changes,
      // Exclude companion-only dummy card from agents if modeAReplies is used, keeping companion info in metadata
      agents: modeAReplies ? finalAgents.filter(a => !a.companion) : finalAgents,
      companion_agent: finalAgents.find(a => a.companion) || null,
      dot_header: cmd.header || 'direct',
      session_mode: observedSessionMode || (!cmd.isSubagentMode ? '普通直聊' : cmd.forceNew ? '新会话' : '续聊原主代理'),
      model: reportedModel,
      requestedEffort: reportedEffort,
      followup: `dot_room_${roomId}`,
      account_email: account.email || null,
      room_id: roomId,
    }
  }
}

module.exports = {
  EFFORT_TO_BANG_CODE,
  BANG_CODE_TO_EFFORT,
  CalpicoClient,
  parseExplicitBangHeader,
  buildDotCommandHeader,
  parseSubagentAck,
  isDirectSubstantiveDeliverable,
  extractChangesFromReply,
  applyPatchToSnapshots,
  buildWriteInstruction,
}
