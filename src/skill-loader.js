'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py'])
const TEXT_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.css', '.html', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.sh'])

function defaultUserSkillRoots() {
  const home = os.homedir()
  return [
    { dir: path.join(home, '.codex', 'skills'), scope: 'codex-global' },
    { dir: path.join(home, '.agents', 'skills'), scope: 'agents-global' },
    { dir: path.join(home, '.claude', 'skills'), scope: 'claude-global' },
    { dir: path.join(home, '.gemini', 'config', 'skills'), scope: 'antigravity-global' },
  ]
}

function buildSkillSearchRoots({ workspaceRoot = null, extraSearchDirs = null, includeUserGlobal = true } = {}) {
  const roots = []
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const ws = path.resolve(workspaceRoot)
    roots.push(
      { dir: path.join(ws, 'skills'), scope: 'workspace' },
      { dir: path.join(ws, '.agents', 'skills'), scope: 'workspace-agents' },
      { dir: path.join(ws, '.claude', 'skills'), scope: 'workspace-claude' },
    )
  }
  if (Array.isArray(extraSearchDirs)) {
    for (const d of extraSearchDirs) {
      if (typeof d === 'string' && d.trim()) {
        roots.push({ dir: path.resolve(d.trim()), scope: 'custom' })
      }
    }
  }
  if (includeUserGlobal) {
    roots.push(...defaultUserSkillRoots())
  }
  return roots
}

function parseSkillFrontmatterDescription(mdText) {
  const m = String(mdText || '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return ''
  const descMatch = m[1].match(/^description\s*:\s*(?:>-\s*\r?\n((?:[ \t]+[^\r\n]+\r?\n?)+)|["']?([^\r\n"']+)["']?)/m)
  if (!descMatch) return ''
  const raw = descMatch[1] || descMatch[2] || ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, 160)
}

function extractExportSignatures(code, ext) {
  const out = []
  const text = String(code || '')
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)\s*(\([^)\n]{0,90}\))?/gm)) {
      out.push(`${m[1]}${m[2] ? m[2].trim() : ''}`)
    }
    for (const m of text.matchAll(/^export\s+const\s+([A-Za-z_$][\w$]*)\b/gm)) {
      out.push(m[1])
    }
  } else if (ext === '.py') {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)\s*(\([^)\n]{0,90}\))?/gm)) {
      if (!m[1].startsWith('_')) out.push(`${m[1]}${m[2] ? m[2].trim() : ''}`)
    }
  }
  return [...new Set(out)].slice(0, 18)
}

function parseSkillSpec(rawSpec) {
  const s = String(rawSpec || '').trim().replace(/^[$@/]+/, '')
  if (!s) return null
  const colonIdx = s.indexOf(':')
  const name = (colonIdx === -1 ? s : s.slice(0, colonIdx)).trim()
  if (!SAFE_SKILL_NAME_RE.test(name)) {
    throw new Error(`Invalid skill name: "${rawSpec}"`)
  }
  const extraFiles = colonIdx === -1
    ? []
    : s
        .slice(colonIdx + 1)
        .split(',')
        .map(x => x.trim().replace(/^\/+/, ''))
        .filter(x => x && !x.includes('..'))
  return { name, extraFiles }
}

function findSkillDir(skillName, searchRoots) {
  for (const root of searchRoots) {
    const candidate = path.join(root.dir, skillName)
    const skillMd = path.join(candidate, 'SKILL.md')
    try {
      if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
        const realDir = fs.realpathSync(candidate)
        return { skillDir: realDir, skillMdPath: path.join(realDir, 'SKILL.md'), scope: root.scope }
      }
    } catch {}
  }
  return null
}

function listAvailableSkills({ workspaceRoot = null, extraSearchDirs = null, includeUserGlobal = true, limit = 80 } = {}) {
  const roots = buildSkillSearchRoots({ workspaceRoot, extraSearchDirs, includeUserGlobal })
  const seen = new Set()
  const out = []

  for (const root of roots) {
    let entries
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= limit) return out
      if (ent.name.startsWith('.') || seen.has(ent.name) || !SAFE_SKILL_NAME_RE.test(ent.name)) continue
      const candidate = path.join(root.dir, ent.name)
      const skillMd = path.join(candidate, 'SKILL.md')
      try {
        if (!fs.existsSync(skillMd) || !fs.statSync(skillMd).isFile()) continue
        const head = fs.readFileSync(skillMd, 'utf8').slice(0, 2000)
        seen.add(ent.name)
        out.push({
          name: ent.name,
          scope: root.scope,
          description: parseSkillFrontmatterDescription(head),
        })
      } catch {}
    }
  }
  return out
}

/**
 * Detect `$skill-name` or `/skill-name` mentions in prompt that correspond to actual installed skills.
 */
function extractPromptSkillMentions(prompt, searchOpts = {}) {
  const text = String(prompt || '')
  if (!text) return []
  const roots = buildSkillSearchRoots(searchOpts)
  const found = []
  const seen = new Set()
  for (const m of text.matchAll(/(?:^|[\s([{"'，。：；])[$]([A-Za-z0-9][A-Za-z0-9._-]{1,63})\b/g)) {
    const name = m[1]
    if (!seen.has(name) && findSkillDir(name, roots)) {
      seen.add(name)
      found.push(name)
    }
  }
  const slashStart = text.trim().match(/^\/([A-Za-z0-9][A-Za-z0-9._-]{1,63})(?=\s|$)/)
  if (slashStart && !seen.has(slashStart[1]) && findSkillDir(slashStart[1], roots)) {
    seen.add(slashStart[1])
    found.push(slashStart[1])
  }
  return found
}

function scanSkillResources(skillDir) {
  const resources = []
  function walk(dir, depth) {
    if (depth > 4 || resources.length >= 120) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (resources.length >= 120) return
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === '__pycache__') continue
      const full = path.join(dir, ent.name)
      const rel = path.relative(skillDir, full).replace(/\\/g, '/')
      if (ent.isDirectory()) {
        walk(full, depth + 1)
      } else if (ent.isFile() && rel !== 'SKILL.md') {
        try {
          const st = fs.statSync(full)
          const ext = path.extname(ent.name).toLowerCase()
          let exportsList = []
          if (CODE_EXTS.has(ext) && st.size <= 160 * 1024) {
            const buf = fs.readFileSync(full)
            if (!buf.includes(0)) {
              exportsList = extractExportSignatures(buf.toString('utf8'), ext)
            }
          }
          resources.push({ rel, full, bytes: st.size, ext, exportsList })
        } catch {}
      }
    }
  }
  walk(skillDir, 0)
  return resources
}

function loadSkillsBundle({
  skillSpecs = [],
  prompt = '',
  workspaceRoot = null,
  extraSearchDirs = null,
  includeUserGlobal = true,
  maxPerSkillBytes = 85 * 1024,
  maxTotalSkillBytes = 180 * 1024,
} = {}) {
  const roots = buildSkillSearchRoots({ workspaceRoot, extraSearchDirs, includeUserGlobal })
  const autoMentions = extractPromptSkillMentions(prompt, { workspaceRoot, extraSearchDirs, includeUserGlobal })
  const rawList = [...(Array.isArray(skillSpecs) ? skillSpecs : []), ...autoMentions]
  if (rawList.length === 0) {
    return { files: [], loadedSkills: [], promptNotice: '' }
  }

  const parsedSpecs = []
  const byName = new Map()
  for (const item of rawList) {
    const spec = parseSkillSpec(item)
    if (!spec) continue
    if (byName.has(spec.name)) {
      const prev = byName.get(spec.name)
      for (const ef of spec.extraFiles) {
        if (!prev.extraFiles.includes(ef)) prev.extraFiles.push(ef)
      }
    } else {
      byName.set(spec.name, spec)
      parsedSpecs.push(spec)
    }
  }

  const files = []
  const loadedSkills = []
  let totalBytesUsed = 0
  const promptLower = String(prompt || '').toLowerCase()

  for (const spec of parsedSpecs.slice(0, 6)) {
    if (totalBytesUsed >= maxTotalSkillBytes) break
    const hit = findSkillDir(spec.name, roots)
    if (!hit) {
      throw new Error(`Skill "${spec.name}" not found in workspace skills/ or ~/.codex/skills, ~/.agents/skills`)
    }

    const skillMdRaw = fs.readFileSync(hit.skillMdPath, 'utf8')
    const resources = scanSkillResources(hit.skillDir)
    const skillBudget = Math.min(maxPerSkillBytes, maxTotalSkillBytes - totalBytesUsed)

    const sections = [
      `# [SKILL SPECIFICATION: ${spec.name}] (scope: ${hit.scope})`,
      `# Local Skill Directory: ${hit.skillDir}`,
      '',
      skillMdRaw.trim(),
    ]

    // Build compact directory & exported API map so Dot knows exact helper signatures (e.g. harness.js / storybook-kit.js / paperkit-3d.js)
    if (resources.length > 0) {
      sections.push('', `## [Skill Bundled Resources & Exported APIs (${resources.length} files)]`)
      for (const r of resources) {
        const kb = (r.bytes / 1024).toFixed(1)
        const sig = r.exportsList.length > 0 ? `  — exports: ${r.exportsList.join(', ')}` : ''
        sections.push(`- \`${r.rel}\` (${kb} KB)${sig}`)
      }
    }

    let currentBytes = Buffer.byteLength(sections.join('\n'), 'utf8')
    const inlinedFiles = ['SKILL.md']

    // Prioritize: (1) explicitly requested subfiles (`skill:ref.md`), (2) files mentioned in prompt or templates, (3) small reference/template docs
    const candidateDocs = resources
      .filter(r => TEXT_EXTS.has(r.ext) && r.bytes > 0 && r.bytes <= 48 * 1024)
      .map(r => {
        const baseNoExt = path.basename(r.rel, r.ext).toLowerCase()
        const explicitHit = spec.extraFiles.some(ef => r.rel === ef || r.rel.endsWith(`/${ef}`))
        const promptHit = baseNoExt.length >= 3 && promptLower.includes(baseNoExt)
        const isTemplate = r.rel.startsWith('templates/') || r.rel.includes('/templates/')
        const isRef = r.rel.startsWith('references/')
        const score = (explicitHit ? 100 : 0) + (promptHit ? 40 : 0) + (isTemplate ? 20 : 0) + (isRef ? 10 : 0)
        return { ...r, score, explicitHit }
      })
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score || a.bytes - b.bytes)

    for (const doc of candidateDocs) {
      if (currentBytes + doc.bytes + 120 > skillBudget && !doc.explicitHit) continue
      if (currentBytes + doc.bytes + 120 > maxTotalSkillBytes - totalBytesUsed + currentBytes) continue
      try {
        const buf = fs.readFileSync(doc.full)
        if (buf.includes(0)) continue
        const block = `\n## [Skill Resource: ${doc.rel}]\n\`\`\`\n${buf.toString('utf8').trim()}\n\`\`\``
        const blockBytes = Buffer.byteLength(block, 'utf8')
        sections.push(block)
        currentBytes += blockBytes
        inlinedFiles.push(doc.rel)
      } catch {}
    }

    const combined = sections.join('\n') + '\n'
    const finalBytes = Buffer.byteLength(combined, 'utf8')
    totalBytesUsed += finalBytes
    const slotName = `skill__${spec.name.replace(/[^A-Za-z0-9._-]/g, '_')}.md`

    files.push({ name: slotName, content: combined })
    loadedSkills.push({
      name: spec.name,
      scope: hit.scope,
      slot_name: slotName,
      bytes: finalBytes,
      inlined_files: inlinedFiles,
    })
  }

  const promptNotice = loadedSkills.length > 0
    ? [
        `[Mandatory Skill Compliance: ${loadedSkills.map(s => s.name).join(', ')}]`,
        `Full SKILL.md specifications and API maps are attached (${loadedSkills.map(s => s.slot_name).join(', ')}). You MUST strictly follow every architectural rule, engine/library requirement, camera/style constraint, and workflow defined in the attached skill(s) rather than inventing generic ad-hoc implementations.`,
        '',
      ].join('\n')
    : ''

  return { files, loadedSkills, promptNotice }
}

module.exports = {
  listAvailableSkills,
  extractPromptSkillMentions,
  loadSkillsBundle,
}
