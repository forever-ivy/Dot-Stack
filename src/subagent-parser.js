'use strict'

const STRUCTURED_PROMPT_HINT = [
  '',
  '[Output Structure Request]',
  'Please preserve each subagent\'s individual findings clearly before your final synthesis using exact Markdown headings:',
  '### [Subagent: <role or path>]',
  '<that subagent\'s detailed reply and evidence>',
  '### [Summary]',
  '<your consolidated final answer>',
].join('\n')

function decoratePromptForSubagentReplies(prompt, { enabled = true, count = 2 } = {}) {
  if (!enabled || count < 1) return prompt
  const base = String(prompt || '')
  if (base.includes('[Output Structure Request]') || base.includes('### [Subagent:')) {
    return base
  }
  if (base.length + STRUCTURED_PROMPT_HINT.length > 32000) {
    return base
  }
  return base + '\n' + STRUCTURED_PROMPT_HINT
}

function normalizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/^\/root\//, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
}

function matchAgentMeta(title, index, agents, usedIndices) {
  if (!Array.isArray(agents) || agents.length === 0) return null
  const key = normalizeKey(title)
  if (key) {
    for (let i = 0; i < agents.length; i++) {
      if (usedIndices.has(i)) continue
      const agentKey = normalizeKey(agents[i].path || agents[i].id)
      if (agentKey && (key.includes(agentKey) || agentKey.includes(key))) {
        usedIndices.add(i)
        return agents[i]
      }
    }
  }
  if (index < agents.length && !usedIndices.has(index)) {
    usedIndices.add(index)
    return agents[index]
  }
  return null
}

function parseSubagentReplies(summary, agents = []) {
  const text = String(summary || '').trim()
  if (!text) return { subagent_replies: [], consolidated_summary: '' }

  // 1) Preferred format: ### [Subagent: ...] ... ### [Summary] ...
  const taggedRe = /^#{2,4}\s*\[(?:Subagent|子代理)\s*[:：]\s*([^\]]+)\]\s*$/gim
  const taggedMatches = [...text.matchAll(taggedRe)]
  if (taggedMatches.length > 0) {
    const summaryHeadingRe = /^#{2,4}\s*\[(?:Summary|汇总|综合汇总)\]\s*$/gim
    const summaryMatch = summaryHeadingRe.exec(text)
    const sections = []
    const used = new Set()

    for (let i = 0; i < taggedMatches.length; i++) {
      const m = taggedMatches[i]
      const start = m.index + m[0].length
      let end = i + 1 < taggedMatches.length ? taggedMatches[i + 1].index : text.length
      if (summaryMatch && summaryMatch.index > start && summaryMatch.index < end) {
        end = summaryMatch.index
      }
      const role = m[1].trim()
      const content = text
        .slice(start, end)
        .replace(/(?:^|\r?\n)(?:---[ \t]*\r?\n)?#{2,4}[ \t]*(?:子代理|Subagent|Agent)[ \t]*\d+[^\r\n]*\s*$/gi, '')
        .replace(/(?:^|\r?\n)---[ \t]*\s*$/g, '')
        .trim()
      const meta = matchAgentMeta(role, i, agents, used)
      sections.push({
        role,
        content,
        agent_id: meta?.id || null,
        path: meta?.path || null,
        status: meta?.status || null,
        model: meta?.model || null,
        effort: meta?.effort || null,
        duration_ms: meta?.duration_ms ?? null,
      })
    }

    const consolidated = summaryMatch
      ? text.slice(summaryMatch.index + summaryMatch[0].length).trim()
      : ''

    return {
      subagent_replies: sections,
      consolidated_summary: consolidated || text,
    }
  }

  // 2) Natural Chinese/English headings: ### 子代理 1, ### 子代理 1（...）, or ### Subagent 1 (...)
  const headingRe = /^#{2,4}[ \t]*(?:子代理|Subagent|Agent)[ \t]*(\d*)[ \t]*(?:[（(:：|-][ \t]*([^\r\n）)]+)[）)]?)?[ \t]*$/gim
  const headingMatches = [...text.matchAll(headingRe)]
  if (headingMatches.length > 0) {
    const endSummaryRe = /^#{2,4}\s*(?:综合汇总|汇总|总结|结论|Summary|Synthesis|Conclusion)\b[^\n]*$/gim
    const endMatch = endSummaryRe.exec(text)
    const sections = []
    const used = new Set()

    for (let i = 0; i < headingMatches.length; i++) {
      const m = headingMatches[i]
      const start = m.index + m[0].length
      let end = i + 1 < headingMatches.length ? headingMatches[i + 1].index : text.length
      if (endMatch && endMatch.index > start && endMatch.index < end) {
        end = endMatch.index
      }
      const num = (m[1] || '').trim()
      const explicitRole = (m[2] || '').trim()
      const meta = matchAgentMeta(explicitRole || num, i, agents, used)
      const fallbackMetaRole = meta?.path ? String(meta.path).replace(/^\/root\//, '') : ''
      const role = explicitRole || fallbackMetaRole || (num ? `子代理 ${num}` : `Subagent ${i + 1}`)
      const content = text.slice(start, end).replace(/(?:^|\r?\n)---[ \t]*\s*$/g, '').trim()
      sections.push({
        role,
        content,
        agent_id: meta?.id || null,
        path: meta?.path || null,
        status: meta?.status || null,
        model: meta?.model || null,
        effort: meta?.effort || null,
        duration_ms: meta?.duration_ms ?? null,
      })
    }
    const consolidated = endMatch ? text.slice(endMatch.index + endMatch[0].length).trim() : ''
    return {
      subagent_replies: sections,
      consolidated_summary: consolidated || text,
    }
  }

  // 3) Natural bullet format: - **子代理 1（服务端视角）**：...
  const bulletRe = /^[-*]\s*\*\*(?:子代理|Subagent|Agent)\s*\d*\s*(?:[（(]([^）)]+)[）)]|[:：]\s*([^*]+))?\*\*\s*[:：]?\s*(.+)$/gim
  const bulletMatches = [...text.matchAll(bulletRe)]
  if (bulletMatches.length > 0) {
    const sections = []
    const used = new Set()
    for (let i = 0; i < bulletMatches.length; i++) {
      const m = bulletMatches[i]
      const role = (m[1] || m[2] || `Subagent ${i + 1}`).trim()
      const content = (m[3] || '').trim()
      const meta = matchAgentMeta(role, i, agents, used)
      sections.push({
        role,
        content,
        agent_id: meta?.id || null,
        path: meta?.path || null,
        status: meta?.status || null,
        model: meta?.model || null,
        effort: meta?.effort || null,
        duration_ms: meta?.duration_ms ?? null,
      })
    }
    const lastBullet = bulletMatches[bulletMatches.length - 1]
    const tail = text.slice(lastBullet.index + lastBullet[0].length).trim()
    return {
      subagent_replies: sections,
      consolidated_summary: tail || text,
    }
  }

  return { subagent_replies: [], consolidated_summary: text }
}

module.exports = {
  STRUCTURED_PROMPT_HINT,
  decoratePromptForSubagentReplies,
  parseSubagentReplies,
}
