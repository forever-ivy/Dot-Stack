'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh'])
const TEXT_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.css', '.html', ...CODE_EXTS])
const IGNORED_SUBDIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', 'rejected'])

function defaultGlobalSkillRoots() {
  const home = os.homedir()
  return [
    { scope: 'codex', dir: path.join(home, '.codex', 'skills') },
    { scope: 'codex-system', dir: path.join(home, '.codex', 'skills', '.system') },
    { scope: 'agents', dir: path.join(home, '.agents', 'skills') },
    { scope: 'claude', dir: path.join(home, '.claude', 'skills') },
    { scope: 'antigravity', dir: path.join(home, '.gemini', 'config', 'skills') },
  ]
}

function resolveSkillSearchRoots({ workspaceRoot = null, customDirs = null } = {}) {
  const roots = []
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const ws = path.resolve(workspaceRoot)
    roots.push(
      { scope: 'workspace', dir: path.join(ws, 'skills') },
      { scope: 'workspace-agents', dir: path.join(ws, '.agents', 'skills') },
      { scope: 'workspace-claude', dir: path.join(ws, '.claude', 'skills') },
      { scope: 'workspace-codex', dir: path.join(ws, '.codex', 'skills') }
    )
  }
  if (Array.isArray(customDirs)) {
    for (const d of customDirs) {
      if (typeof d === 'string' && d.trim()) {
        roots.push({ scope: 'custom', dir: path.resolve(d.trim()) })
      }
    }
  } else {
    roots.push(...defaultGlobalSkillRoots())
  }
  return roots
}

function listAvailableSkills({ workspaceRoot = null, customDirs = null } = {}) {
  const roots = resolveSkillSearchRoots({ workspaceRoot, customDirs })
  const byName = new Map()

  for (const root of roots) {
    let entries
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (!SKILL_NAME_RE.test(ent.name) || ent.name.startsWith('.')) continue
      if (byName.has(ent.name.toLowerCase())) continue
      const candidateDir = path.join(root.dir, ent.name)
      const skillMd = path.join(candidateDir, 'SKILL.md')
      try {
        const st = fs.statSync(skillMd)
        if (st.isFile()) {
          byName.set(ent.name.toLowerCase(), {
            name: ent.name,
            scope: root.scope,
            dir: fs.realpathSync(candidateDir),
            skillMdPath: fs.realpathSync(skillMd),
          })
        }
      } catch {
        // Ignore broken symlinks or folders without SKILL.md
      }
    }
  }
  return [...byName.values()]
}

function detectMentionedSkills(prompt, availableSkills = []) {
  const text = String(prompt || '')
  if (!text || !Array.isArray(availableSkills) || availableSkills.length === 0) return []
  const lowerText = text.toLowerCase()
  const matched = []

  for (const sk of availableSkills) {
    const name = sk.name
    const lower = name.toLowerCase()
    const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    // 1) Explicit slash/dollar skill invocation (not mid-path): `$paper-storybook` or `/paper-storybook`
    const invokeRe = new RegExp(`(?:^|[\\s（(【"'“\`])[$\\/]${escaped}(?![A-Za-z0-9_./-])`, 'i')
    if (invokeRe.test(text)) {
      matched.push(name)
      continue
    }

    // 2) Workspace-scoped skill or explicit "xxx skill / 按 xxx" mention for hyphenated skill names (>= 6 chars)
    if (lower.includes('-') && lower.length >= 6 && lowerText.includes(lower)) {
      const isWorkspaceSkill = String(sk.scope || '').startsWith('workspace')
      const skillContextRe = isWorkspaceSkill
        ? new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i')
        : new RegExp(`(?:按|按照|遵循|使用|加载|follow|use|skill)[:：\\s\`'"]*${escaped}|${escaped}[\\s\`'"]*skill`, 'i')
      if (skillContextRe.test(text)) {
        matched.push(name)
      }
    }
  }

  return matched.slice(0, 4)
}

function extractExportSignatures(content, ext) {
  const lines = []
  const text = String(content || '')
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)\s*(\([^)\n]{0,100}\))?/gm)) {
      lines.push(`${m[1]}${m[2] ? m[2].trim() : ''}`)
    }
  } else if (ext === '.py') {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)\s*(\([^)\n]{0,100}\))?/gm)) {
      if (!m[1].startsWith('_')) {
        lines.push(`${m[1]}${m[2] ? m[2].trim() : ''}`)
      }
    }
  }
  return lines.slice(0, 24)
}

function walkSkillDirectory(skillDir, { maxEntries = 80 } = {}) {
  const files = []
  const visitedDirs = new Set()
  try {
    visitedDirs.add(fs.realpathSync(skillDir))
  } catch {}

  function walk(cur, logicalRelBase = '') {
    if (files.length >= maxEntries) return
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (files.length >= maxEntries) return
      if (ent.name.startsWith('.')) continue
      const full = path.join(cur, ent.name)
      const rel = logicalRelBase ? `${logicalRelBase}/${ent.name}` : ent.name

      let isDir = ent.isDirectory()
      let isFile = ent.isFile()
      let st = null
      if (ent.isSymbolicLink()) {
        try {
          st = fs.statSync(full)
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
      }

      if (isDir) {
        if (IGNORED_SUBDIRS.has(ent.name)) continue
        try {
          const realSub = fs.realpathSync(full)
          if (visitedDirs.has(realSub)) continue
          visitedDirs.add(realSub)
        } catch {
          continue
        }
        walk(full, rel)
      } else if (isFile) {
        if (rel === 'SKILL.md') continue
        try {
          const stat = st || fs.statSync(full)
          files.push({ full, rel, size: stat.size, ext: path.extname(ent.name).toLowerCase() })
        } catch {}
      }
    }
  }
  walk(skillDir, '')
  return files
}

function packSingleSkill(skillEntry, promptText, perSkillBudgetBytes) {
  let skillMdContent = ''
  try {
    skillMdContent = fs.readFileSync(skillEntry.skillMdPath, 'utf8')
  } catch {
    return null
  }

  const subFiles = walkSkillDirectory(skillEntry.dir)
  const sections = [
    `# SKILL SPECIFICATION: ${skillEntry.name} (source: ${skillEntry.scope})`,
    '',
    skillMdContent.trim(),
  ]
  const includedFiles = ['SKILL.md']

  // Build compact directory & exported API surface index for assets/lib, templates, scripts, references
  if (subFiles.length > 0) {
    const mapLines = ['', `## Skill Directory & Library API Index (${skillEntry.name})`]
    for (const f of subFiles) {
      let apiHint = ''
      if (CODE_EXTS.has(f.ext) && f.size <= 160 * 1024) {
        try {
          const buf = fs.readFileSync(f.full)
          if (!buf.includes(0)) {
            const sigs = extractExportSignatures(buf.toString('utf8'), f.ext)
            if (sigs.length > 0) apiHint = ` -> exports: ${sigs.join(', ')}`
          }
        } catch {}
      }
      mapLines.push(`- ${f.rel} (${(f.size / 1024).toFixed(1)} KB)${apiHint}`)
    }
    sections.push(mapLines.join('\n'))
  }

  let usedBytes = Buffer.byteLength(sections.join('\n\n'), 'utf8')
  const combinedSearchContext = `${skillMdContent}\n${promptText || ''}`.toLowerCase()

  // Score supporting text files (references/*.md, templates/*, assets/lib/*.js) by relevance & priority
  const candidates = subFiles
    .filter(f => TEXT_EXTS.has(f.ext) && f.size > 0 && f.size <= 48 * 1024)
    .map(f => {
      const base = path.basename(f.rel).toLowerCase()
      const stem = base.replace(/\.[^.]+$/, '')
      let score = 0
      if (combinedSearchContext.includes(f.rel.toLowerCase()) || combinedSearchContext.includes(base)) score += 10
      if (stem.length >= 4 && String(promptText || '').toLowerCase().includes(stem)) score += 8
      if (f.rel.startsWith('assets/templates/')) score += 6
      if (f.rel.startsWith('references/')) score += 5
      if (f.rel.startsWith('assets/lib/')) score += 4
      return { ...f, score }
    })
    .filter(f => f.score > 0)
    .sort((a, b) => b.score - a.score || a.size - b.size)

  for (const cand of candidates) {
    if (usedBytes >= perSkillBudgetBytes) break
    try {
      const buf = fs.readFileSync(cand.full)
      if (buf.includes(0)) continue
      const text = buf.toString('utf8').trim()
      const block = `\n## Skill Resource: ${cand.rel}\n${text}`
      const blockBytes = Buffer.byteLength(block, 'utf8')
      if (usedBytes + blockBytes > perSkillBudgetBytes) continue
      sections.push(block)
      usedBytes += blockBytes
      includedFiles.push(cand.rel)
    } catch {}
  }

  const finalContent = sections.join('\n\n') + '\n'
  return {
    slotName: `skill__${skillEntry.name.replace(/[^A-Za-z0-9._-]/g, '_')}.md`,
    content: finalContent,
    meta: {
      name: skillEntry.name,
      scope: skillEntry.scope,
      bytes: Buffer.byteLength(finalContent, 'utf8'),
      included_files: includedFiles,
    },
  }
}

function loadAndPackSkills({
  requestedSkills = [],
  prompt = '',
  workspaceRoot = null,
  customDirs = null,
  autoDetect = true,
  maxTotalBytes = 140 * 1024,
} = {}) {
  const explicitList = Array.isArray(requestedSkills)
    ? requestedSkills.map(s => String(s || '').trim().replace(/^[$@/]+/, '')).filter(Boolean)
    : []

  if (explicitList.length === 0 && !autoDetect) {
    return { items: [], skillsLoaded: [], skillNotice: '' }
  }

  const available = listAvailableSkills({ workspaceRoot, customDirs })
  const byLower = new Map(available.map(s => [s.name.toLowerCase(), s]))

  const wantedNames = []
  const seenLower = new Set()

  for (const reqName of explicitList) {
    if (!SKILL_NAME_RE.test(reqName)) {
      throw new Error(`Invalid skill name "${reqName}"`)
    }
    const hit = byLower.get(reqName.toLowerCase())
    if (!hit) {
      throw new Error(`Skill "${reqName}" not found in workspace skills/ or local skill libraries (~/.codex/skills, ~/.agents/skills)`)
    }
    if (!seenLower.has(hit.name.toLowerCase())) {
      seenLower.add(hit.name.toLowerCase())
      wantedNames.push(hit.name)
    }
  }

  if (autoDetect && wantedNames.length < 4) {
    const detected = detectMentionedSkills(prompt, available)
    for (const detName of detected) {
      if (wantedNames.length >= 4) break
      if (!seenLower.has(detName.toLowerCase())) {
        seenLower.add(detName.toLowerCase())
        wantedNames.push(detName)
      }
    }
  }

  if (wantedNames.length === 0) {
    return { items: [], skillsLoaded: [], skillNotice: '' }
  }

  const perSkillBudget = Math.max(28 * 1024, Math.floor(maxTotalBytes / wantedNames.length))
  const items = []
  const skillsLoaded = []

  for (const name of wantedNames.slice(0, 4)) {
    const entry = byLower.get(name.toLowerCase())
    if (!entry) continue
    const packed = packSingleSkill(entry, prompt, perSkillBudget)
    if (packed) {
      items.push({
        name: packed.slotName,
        content: packed.content,
        priority: 2,
        editable: false,
        stable: true,
      })
      skillsLoaded.push(packed.meta)
    }
  }

  const skillNotice = skillsLoaded.length > 0
    ? [
        `[Mandatory Skill Specification Loaded: ${skillsLoaded.map(s => `${s.name} (${s.slotName || `skill__${s.name}.md`})`).join(', ')}]`,
        'You MUST strictly follow the architecture, engine libraries, visual/coding constraints, and workflow defined in the attached skill specification(s). Do NOT bypass the skill\'s required libraries or substitute generic fallbacks.',
        '',
      ].join('\n')
    : ''

  return { items, skillsLoaded, skillNotice }
}

module.exports = {
  listAvailableSkills,
  detectMentionedSkills,
  loadAndPackSkills,
}
