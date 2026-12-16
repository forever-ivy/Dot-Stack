/**
 * Typed port of src/subagent-parser.js.
 * Same regexes, same fallback order, same output shape as the JS module.
 */

export const STRUCTURED_PROMPT_HINT: string = [
  '',
  "[Output Structure Request]",
  "Please preserve each subagent's individual findings clearly before your final synthesis using exact Markdown headings:",
  '### [Subagent: <role or path>]',
  "<that subagent's detailed reply and evidence>",
  '### [Summary]',
  '<your consolidated final answer>',
].join('\n')

export interface DecorateOptions {
  /** When false, the prompt is returned untouched. */
  enabled?: boolean
  /** Expected subagent count; < 1 means no decoration. */
  count?: number
}

export interface AgentMeta {
  id?: string | null
  path?: string | null
  status?: string | null
  model?: string | null
  effort?: string | null
  duration_ms?: number | null
}

export interface SubagentReply {
  role: string
  content: string
  agent_id: string | null
  path: string | null
  status: string | null
  model: string | null
  effort: string | null
  duration_ms: number | null
}

export interface ParsedReplies {
  subagent_replies: SubagentReply[]
  consolidated_summary: string
}

/** Cap on prompt + hint length; beyond this the prompt is left alone. */
const MAX_DECORATED_LENGTH = 32000

/**
 * Append the structured-output hint once, unless it is already present,
 * decoration is disabled, or the prompt is already too long.
 */
export function decoratePromptForSubagentReplies(
  prompt: string | null | undefined,
  { enabled = true, count = 2 }: DecorateOptions = {},
): string {
  if (!enabled || count < 1) return prompt as string
  const base = String(prompt || '')
  if (base.includes('[Output Structure Request]') || base.includes('### [Subagent:')) {
    return base
  }
  if (base.length + STRUCTURED_PROMPT_HINT.length > MAX_DECORATED_LENGTH) {
    return base
  }
  return base + '\n' + STRUCTURED_PROMPT_HINT
}

function normalizeKey(str: string | null | undefined): string {
  return String(str || '')
    .toLowerCase()
    .replace(/^\/root\//, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
}

/**
 * Pair a parsed section title with the upstream agent that produced it:
 * 1) fuzzy key match on path/id, then 2) positional fallback.
 * Each agent index is consumed at most once.
 */
function matchAgentMeta(
  title: string,
  index: number,
  agents: AgentMeta[] | null | undefined,
  usedIndices: Set<number>,
): AgentMeta | null {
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

function toReply(role: string, content: string, meta: AgentMeta | null): SubagentReply {
  return {
    role,
    content,
    agent_id: meta?.id || null,
    path: meta?.path || null,
    status: meta?.status || null,
    model: meta?.model || null,
    effort: meta?.effort || null,
    duration_ms: meta?.duration_ms ?? null,
  }
}

/**
 * Parse a synthesis answer into per-subagent replies plus the consolidated text.
 * Tries: (1) ### [Subagent: x] headings, (2) natural 子代理/Subagent headings,
 * (3) markdown bullets, then (4) gives up and returns the whole text.
 */
export function parseSubagentReplies(
  summary: string | null | undefined,
  agents: AgentMeta[] = [],
): ParsedReplies {
  const text = String(summary || '').trim()
  if (!text) return { subagent_replies: [], consolidated_summary: '' }

  // 1) Preferred format: ### [Subagent: ...] ... ### [Summary] ...
  const taggedRe = /^#{2,4}\s*\[(?:Subagent|子代理)\s*[:：]\s*([^\]]+)\]\s*$/gim
  const taggedMatches = [...text.matchAll(taggedRe)]
  if (taggedMatches.length > 0) {
    const summaryHeadingRe = /^#{2,4}\s*\[(?:Summary|汇总|综合汇总)\]\s*$/gim
    const summaryMatch = summaryHeadingRe.exec(text)
    const sections: SubagentReply[] = []
    const used = new Set<number>()

    for (let i = 0; i < taggedMatches.length; i++) {
      const m = taggedMatches[i]
      const start = (m.index ?? 0) + m[0].length
      let end = i + 1 < taggedMatches.length ? (taggedMatches[i + 1].index ?? 0) : text.length
      if (summaryMatch && (summaryMatch.index ?? 0) > start && (summaryMatch.index ?? 0) < end) {
        end = summaryMatch.index ?? 0
      }
      const role = m[1].trim()
      const content = text
        .slice(start, end)
        .replace(/(?:^|\r?\n)(?:---[ \t]*\r?\n)?#{2,4}[ \t]*(?:子代理|Subagent|Agent)[ \t]*\d+[^\r\n]*\s*$/gi, '')
        .replace(/(?:^|\r?\n)---[ \t]*\s*$/g, '')
        .trim()
      sections.push(toReply(role, content, matchAgentMeta(role, i, agents, used)))
    }

    const consolidated = summaryMatch
      ? text.slice((summaryMatch.index ?? 0) + summaryMatch[0].length).trim()
      : ''

    return {
      subagent_replies: sections,
      consolidated_summary: consolidated || text,
    }
  }

  // 2) Natural Chinese/English headings
  const headingRe = /^#{2,4}[ \t]*(?:子代理|Subagent|Agent)[ \t]*(\d*)[ \t]*(?:[（(:：|-][ \t]*([^\r\n）)]+)[）)]?)?[ \t]*$/gim
  const headingMatches = [...text.matchAll(headingRe)]
  if (headingMatches.length > 0) {
    const endSummaryRe = /^#{2,4}\s*(?:综合汇总|汇总|总结|结论|Summary|Synthesis|Conclusion)\b[^\n]*$/gim
    const endMatch = endSummaryRe.exec(text)
    const sections: SubagentReply[] = []
    const used = new Set<number>()

    for (let i = 0; i < headingMatches.length; i++) {
      const m = headingMatches[i]
      const start = (m.index ?? 0) + m[0].length
      let end = i + 1 < headingMatches.length ? (headingMatches[i + 1].index ?? 0) : text.length
      if (endMatch && (endMatch.index ?? 0) > start && (endMatch.index ?? 0) < end) {
        end = endMatch.index ?? 0
      }
      const num = (m[1] || '').trim()
      const explicitRole = (m[2] || '').trim()
      const meta = matchAgentMeta(explicitRole || num, i, agents, used)
      const fallbackMetaRole = meta?.path ? String(meta.path).replace(/^\/root\//, '') : ''
      const role = explicitRole || fallbackMetaRole || (num ? `子代理 ${num}` : `Subagent ${i + 1}`)
      const content = text.slice(start, end).replace(/(?:^|\r?\n)---[ \t]*\s*$/g, '').trim()
      sections.push(toReply(role, content, meta))
    }
    const consolidated = endMatch ? text.slice((endMatch.index ?? 0) + endMatch[0].length).trim() : ''
    return {
      subagent_replies: sections,
      consolidated_summary: consolidated || text,
    }
  }

  // 3) Natural bullet format
  const bulletRe = /^[-*]\s*\*\*(?:子代理|Subagent|Agent)\s*\d*\s*(?:[（(]([^）)]+)[）)]|[:：]\s*([^*]+))?\*\*\s*[:：]?\s*(.+)$/gim
  const bulletMatches = [...text.matchAll(bulletRe)]
  if (bulletMatches.length > 0) {
    const sections: SubagentReply[] = []
    const used = new Set<number>()
    for (let i = 0; i < bulletMatches.length; i++) {
      const m = bulletMatches[i]
      const role = (m[1] || m[2] || `Subagent ${i + 1}`).trim()
      const content = (m[3] || '').trim()
      sections.push(toReply(role, content, matchAgentMeta(role, i, agents, used)))
    }
    const lastBullet = bulletMatches[bulletMatches.length - 1]
    const tail = text.slice((lastBullet.index ?? 0) + lastBullet[0].length).trim()
    return {
      subagent_replies: sections,
      consolidated_summary: tail || text,
    }
  }

  return { subagent_replies: [], consolidated_summary: text }
}
