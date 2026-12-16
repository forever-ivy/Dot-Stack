'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { probeMediaFiles } = require('./media-probe')
const { isEditableName } = require('./write-scope')
const { loadAndPackSkills } = require('./skill-loader')

const MAX_BRIDGE_FILES = 20
const SAFE_TOTAL_BYTES = 500 * 1024 // Leave 12 KB headroom under bridge's 512 KB cap
const REPO_MAP_CACHE_TTL_MS = 5000
const repoMapCache = new Map()
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache',
  'coverage', '__pycache__', '.venv', 'venv', 'target', '.idea', '.vscode',
])

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex')
}

function resolveWorkspaceRoot(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new Error('workspace_root must be a valid directory path')
  }
  const abs = path.resolve(workspaceRoot)
  let real
  try {
    real = fs.realpathSync(abs)
  } catch {
    throw new Error(`workspace_root does not exist: ${workspaceRoot}`)
  }
  if (!fs.statSync(real).isDirectory()) {
    throw new Error(`workspace_root is not a directory: ${workspaceRoot}`)
  }
  return real
}

function resolveInsideWorkspace(realRoot, targetPath, { allowMissing = false } = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('file path must be a non-empty string')
  }
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath)

  let realTarget
  if (fs.existsSync(candidate)) {
    realTarget = fs.realpathSync(candidate)
  } else if (allowMissing) {
    const tail = []
    let cur = candidate
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur)
      if (parent === cur) {
        throw new Error(`Parent directory does not exist for new file: ${targetPath}`)
      }
      tail.unshift(path.basename(cur))
      cur = parent
    }
    const realAncestor = fs.realpathSync(cur)
    realTarget = tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor
  } else {
    throw new Error(`File does not exist: ${targetPath}`)
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error(`Path escapes workspace_root: ${targetPath}`)
  }

  const relPath = path.relative(realRoot, realTarget)
  return { absPath: realTarget, relPath }
}

function readTextSnapshot(absPath, { allowMissing = false } = {}) {
  if (!fs.existsSync(absPath)) {
    if (allowMissing) return { content: '', missing: true }
    throw new Error(`File not found: ${absPath}`)
  }
  const stat = fs.statSync(absPath)
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${absPath}`)
  }
  const buf = fs.readFileSync(absPath)
  if (buf.includes(0)) {
    throw new Error(`Binary file is not supported as text snapshot: ${path.basename(absPath)} (use media_paths for video/audio)`)
  }
  return { content: buf.toString('utf8'), missing: false }
}

function extractSymbols(content, ext) {
  const syms = []
  const text = String(content || '')
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (const m of text.matchAll(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
      syms.push(m[1])
    }
    for (const m of text.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/gm)) {
      syms.push(m[1])
    }
  } else if (ext === '.py') {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)/gm)) {
      syms.push(m[1])
    }
  } else if (['.go', '.rs', '.swift'].includes(ext)) {
    for (const m of text.matchAll(/^(?:pub\s+)?(?:async\s+)?(?:fn|func|struct|class|enum|type)\s+([A-Za-z_][\w]*)/gm)) {
      syms.push(m[1])
    }
  }
  return [...new Set(syms)].slice(0, 12)
}

function generateRepoMap(realRoot, { maxFiles = 180, maxBytes = 20 * 1024 } = {}) {
  const cacheKey = `${realRoot}::${maxFiles}::${maxBytes}`
  const hit = repoMapCache.get(cacheKey)
  if (hit && (Date.now() - hit.ts) <= REPO_MAP_CACHE_TTL_MS) {
    return hit.text
  }
  const lines = [`# Repo Map (${path.basename(realRoot)})`]
  let count = 0

  function walk(dir) {
    if (count >= maxFiles) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (count >= maxFiles) return
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue
        walk(full)
      } else if (ent.isFile()) {
        count++
        const rel = path.relative(realRoot, full)
        const ext = path.extname(ent.name).toLowerCase()
        let symStr = ''
        if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.swift'].includes(ext)) {
          try {
            const st = fs.statSync(full)
            if (st.size <= 128 * 1024) {
              const syms = extractSymbols(fs.readFileSync(full, 'utf8'), ext)
              if (syms.length) symStr = `  [${syms.join(', ')}]`
            }
          } catch {}
        }
        lines.push(`- ${rel}${symStr}`)
      }
    }
  }

  walk(realRoot)
  if (count >= maxFiles) lines.push(`... (truncated at ${maxFiles} files)`)
  let text = lines.join('\n') + '\n'
  if (Buffer.byteLength(text) > maxBytes) {
    text = truncateHeadTail(text, maxBytes).text
  }
  repoMapCache.set(cacheKey, { ts: Date.now(), text })
  if (repoMapCache.size > 24) {
    repoMapCache.delete(repoMapCache.keys().next().value)
  }
  return text
}

function globToRegExp(pattern) {
  let pat = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!pat) return null
  // Expand simple brace alternatives like *.{js,ts}
  const braceMatch = pat.match(/\{([^{}]+)\}/)
  if (braceMatch) {
    const parts = braceMatch[1].split(',').map(s => s.trim()).filter(Boolean)
    if (parts.length > 0) {
      const regexes = parts
        .map(p => globToRegExp(pat.slice(0, braceMatch.index) + p + pat.slice(braceMatch.index + braceMatch[0].length)))
        .filter(Boolean)
      return { test: str => regexes.some(r => r.test(str)) }
    }
  }

  let re = '^'
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.+/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('+()^$.[]|\\'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re)
}

function expandWorkspaceGlobs(realRoot, patterns = [], { maxMatches = 80 } = {}) {
  const matchers = (Array.isArray(patterns) ? patterns : [])
    .map(globToRegExp)
    .filter(Boolean)
  if (matchers.length === 0) return []

  const matchedRelPaths = []
  function walk(dir) {
    if (matchedRelPaths.length >= maxMatches) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (matchedRelPaths.length >= maxMatches) return
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue
        walk(full)
      } else if (ent.isFile()) {
        let realFull
        try {
          realFull = fs.realpathSync(full)
        } catch {
          continue
        }
        if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) continue
        const rel = path.relative(realRoot, realFull).replace(/\\/g, '/')
        if (!matchers.some(m => m.test(rel))) continue
        try {
          const buf = fs.readFileSync(realFull)
          if (buf.includes(0)) continue // skip binary files automatically in glob expansion
          matchedRelPaths.push(path.relative(realRoot, realFull))
        } catch {}
      }
    }
  }

  walk(realRoot)
  return matchedRelPaths
}

function getGitChangedPaths(realRoot, { maxFiles = MAX_BRIDGE_FILES } = {}) {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], { cwd: realRoot, encoding: 'utf8', timeout: 5000 })
    const relPaths = []
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim() || relPaths.length >= maxFiles) continue
      const status = line.slice(0, 2)
      if (status.includes('D')) continue
      let rel = line.slice(3).trim()
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim()
      if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1)
      try {
        const info = resolveInsideWorkspace(realRoot, rel, { allowMissing: false })
        if (!fs.statSync(info.absPath).isFile()) continue
        const buf = fs.readFileSync(info.absPath)
        if (buf.includes(0)) continue
        relPaths.push(info.relPath)
      } catch {}
    }
    return relPaths
  } catch {
    return []
  }
}

function getGitDiffSnapshot(realRoot) {
  try {
    const status = execFileSync('git', ['status', '--short'], { cwd: realRoot, encoding: 'utf8', timeout: 5000 }).trim()
    let diff = ''
    try {
      diff = execFileSync('git', ['diff', 'HEAD'], { cwd: realRoot, encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024 })
    } catch {
      diff = execFileSync('git', ['diff'], { cwd: realRoot, encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024 })
    }
    const parts = []
    if (status) parts.push(`# git status --short\n${status}`)
    if (diff.trim()) parts.push(`# git diff\n${diff}`)
    return parts.length ? parts.join('\n\n') + '\n' : null
  } catch {
    return null
  }
}

function truncateHeadTail(text, maxBytes) {
  const originalBytes = Buffer.byteLength(text)
  if (originalBytes <= maxBytes) return { text, truncated: false, originalBytes, keptBytes: originalBytes }
  if (maxBytes < 200) {
    const slice = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8')
    return { text: slice, truncated: true, originalBytes, keptBytes: Buffer.byteLength(slice) }
  }
  const marker = `\n\n... [truncated ${originalBytes - maxBytes} bytes to fit 512 KB delegate budget] ...\n\n`
  const markerBytes = Buffer.byteLength(marker)
  const avail = Math.max(64, maxBytes - markerBytes)
  const headBudget = Math.floor(avail * 0.4)
  const tailBudget = avail - headBudget
  const buf = Buffer.from(text, 'utf8')
  const head = buf.subarray(0, headBudget).toString('utf8')
  const tail = buf.subarray(Math.max(headBudget, buf.length - tailBudget)).toString('utf8')
  const combined = head + marker + tail
  return {
    text: combined,
    truncated: true,
    originalBytes,
    keptBytes: Buffer.byteLength(combined),
  }
}

function allocateUniqueName(relPath, baseCounts, usedNames) {
  const base = path.basename(relPath)
  let name = (baseCounts.get(base) || 0) > 1
    ? relPath.replace(/[\\/]+/g, '__').replace(/^\.+/, '')
    : base
  name = name.replace(/[\x00-\x1f\\/]/g, '_') || 'file.txt'
  if (name === '.' || name === '..') name = '_file.txt'
  let candidate = name
  let n = 2
  while (usedNames.has(candidate)) {
    const ext = path.extname(name)
    const stem = ext ? name.slice(0, -ext.length) : name
    candidate = `${stem}_${n++}${ext}`
  }
  usedNames.add(candidate)
  return candidate
}

const IMAGE_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
})
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

async function packWorkspaceContext({
  workspaceRoot,
  prompt = '',
  skills = [],
  skillSearchDirs = null,
  autoDetectSkills = true,
  editablePaths = [],
  editableDirs = [],
  editableFromGit = false,
  readonlyPaths = [],
  readonlyGlobs = [],
  inlineFiles = [],
  includeGitDiff = false,
  includeRepoMap = false,
  mediaPaths = [],
  imagePaths = [],
  commandOutputs = [],
  maxTotalBytes = SAFE_TOTAL_BYTES,
  mediaTimeoutMs = 25000,
  mediaCacheFile = null,
} = {}) {
  const realRoot = workspaceRoot ? resolveWorkspaceRoot(workspaceRoot) : null
  const packedSkills = loadAndPackSkills({
    requestedSkills: skills,
    prompt,
    workspaceRoot: realRoot,
    customDirs: skillSearchDirs,
    autoDetect: autoDetectSkills,
  })

  const hasLocalArgs = Boolean(
    workspaceRoot ||
    packedSkills.items.length ||
    editablePaths.length ||
    editableDirs.length ||
    editableFromGit ||
    readonlyPaths.length ||
    readonlyGlobs.length ||
    includeGitDiff ||
    includeRepoMap ||
    mediaPaths.length ||
    imagePaths.length ||
    commandOutputs.length
  )

  if (!hasLocalArgs) {
    const slotNames = inlineFiles.map(f => String(f.name || '').trim()).filter(Boolean)
    const sentFileHashes = {}
    for (const f of inlineFiles) {
      if (f?.name) sentFileHashes[f.name] = sha256(String(f.content || ''))
    }
    return {
      files: inlineFiles,
      imageItems: [],
      workspaceRoot: null,
      localFileMap: null,
      sentFileHashes: Object.keys(sentFileHashes).length ? sentFileHashes : null,
      editableSlotNames: slotNames,
      editableDirPrefixes: [],
      readonlySlotNames: [],
      sourcePaths: slotNames,
      skillNotice: '',
      packingReport: null,
    }
  }

  if ((editablePaths.length || editableDirs.length || editableFromGit || readonlyPaths.length || readonlyGlobs.length || includeGitDiff || includeRepoMap || mediaPaths.length || imagePaths.length) && !realRoot) {
    throw new Error('workspace_root is required when using editable_paths, editable_dirs, editable_from_git, readonly_paths, readonly_globs, media_paths, image_paths, include_git_diff, or include_repo_map')
  }

  const effectiveEditableInputs = [...editablePaths]
  if (editableFromGit && realRoot) {
    effectiveEditableInputs.push(...getGitChangedPaths(realRoot))
  }

  const effectiveReadonlyInputs = [...readonlyPaths]
  if (readonlyGlobs.length > 0 && realRoot) {
    effectiveReadonlyInputs.push(...expandWorkspaceGlobs(realRoot, readonlyGlobs))
  }

  const usedNames = new Set()
  const localFileMap = {}
  const editableItems = []
  const readonlyItems = []
  const seenAbs = new Set()

  // Resolve editable paths & editable directories (allowing brand-new files created by Dot inside authorized directories)
  const resolvedEditable = []
  const editableDirSet = new Set()
  const addAuthorizedDir = rawDir => {
    const info = resolveInsideWorkspace(realRoot, rawDir, { allowMissing: true })
    const normRel = info.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    editableDirSet.add(normRel) // '' means workspaceRoot itself
    if (fs.existsSync(info.absPath) && fs.statSync(info.absPath).isDirectory()) {
      const globPat = normRel ? `${normRel}/**` : '**'
      const subMatches = expandWorkspaceGlobs(realRoot, [globPat], { maxMatches: 10 })
      for (const subRel of subMatches) {
        if (resolvedEditable.length >= 16) break
        const subInfo = resolveInsideWorkspace(realRoot, subRel, { allowMissing: false })
        if (seenAbs.has(subInfo.absPath)) continue
        seenAbs.add(subInfo.absPath)
        const snap = readTextSnapshot(subInfo.absPath, { allowMissing: false })
        resolvedEditable.push({ ...subInfo, content: snap.content, missing: false })
      }
    }
  }

  for (const d of editableDirs) {
    if (typeof d === 'string' && d.trim()) addAuthorizedDir(d.trim())
  }

  for (const p of effectiveEditableInputs) {
    const rawStr = String(p || '').trim()
    if (!rawStr) continue
    const looksLikeDirHint = /[\\/]$/.test(rawStr)
    const info = resolveInsideWorkspace(realRoot, rawStr, { allowMissing: true })
    const existsAsDir = fs.existsSync(info.absPath) && fs.statSync(info.absPath).isDirectory()
    if (looksLikeDirHint || existsAsDir) {
      addAuthorizedDir(rawStr)
      continue
    }
    if (seenAbs.has(info.absPath)) continue
    seenAbs.add(info.absPath)
    const snap = readTextSnapshot(info.absPath, { allowMissing: true })
    resolvedEditable.push({ ...info, content: snap.content, missing: snap.missing })
  }
  const editableDirPrefixes = [...editableDirSet]

  // Resolve local visual inspection images (PNG / JPG / WebP / GIF)
  const imageItems = []
  const seenImgAbs = new Set()
  for (const imgInput of imagePaths.slice(0, 8)) {
    const info = resolveInsideWorkspace(realRoot, imgInput, { allowMissing: false })
    if (seenImgAbs.has(info.absPath)) continue
    seenImgAbs.add(info.absPath)
    const st = fs.statSync(info.absPath)
    if (!st.isFile()) throw new Error(`Image path is not a file: ${imgInput}`)
    const ext = path.extname(info.absPath).toLowerCase()
    const mimeType = IMAGE_MIME_BY_EXT[ext]
    if (!mimeType) {
      throw new Error(`Unsupported image extension "${ext}" for ${imgInput}. Supported: .png, .jpg, .jpeg, .webp, .gif`)
    }
    if (st.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image "${info.relPath}" (${(st.size / (1024 * 1024)).toFixed(1)} MB) exceeds 12 MB limit`)
    }
    imageItems.push({
      absPath: info.absPath,
      relPath: info.relPath.replace(/\\/g, '/'),
      name: path.basename(info.absPath),
      mimeType,
      bytes: st.size,
    })
  }

  // Resolve readonly paths (also gracefully expands directory paths into non-binary text files)
  const resolvedReadonly = []
  for (const p of effectiveReadonlyInputs) {
    const info = resolveInsideWorkspace(realRoot, p, { allowMissing: false })
    if (fs.existsSync(info.absPath) && fs.statSync(info.absPath).isDirectory()) {
      const subMatches = expandWorkspaceGlobs(realRoot, [`${info.relPath.replace(/\\/g, '/')}/**`], { maxMatches: 40 })
      for (const subRel of subMatches) {
        const subInfo = resolveInsideWorkspace(realRoot, subRel, { allowMissing: false })
        if (seenAbs.has(subInfo.absPath)) continue
        seenAbs.add(subInfo.absPath)
        const snap = readTextSnapshot(subInfo.absPath, { allowMissing: false })
        resolvedReadonly.push({ ...subInfo, content: snap.content })
      }
      continue
    }
    if (seenAbs.has(info.absPath)) continue
    seenAbs.add(info.absPath)
    const snap = readTextSnapshot(info.absPath, { allowMissing: false })
    resolvedReadonly.push({ ...info, content: snap.content })
  }

  // Sort deterministically by relative path to maximize prompt prefix-cache stability across turns
  resolvedEditable.sort((a, b) => a.relPath.localeCompare(b.relPath))
  resolvedReadonly.sort((a, b) => a.relPath.localeCompare(b.relPath))

  // Compute basename frequencies across all file inputs to disambiguate cleanly
  const baseCounts = new Map()
  for (const f of [...resolvedEditable, ...resolvedReadonly]) {
    const b = path.basename(f.relPath)
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1)
  }

  // Reserve names for inline files first
  const inlineItems = []
  for (const f of inlineFiles) {
    const clean = allocateUniqueName(String(f.name || 'inline.txt'), new Map(), usedNames)
    inlineItems.push({ name: clean, content: String(f.content || ''), priority: 1, editable: true })
  }

  // Tier 1: Editable files
  for (const item of resolvedEditable) {
    const flatName = allocateUniqueName(item.relPath, baseCounts, usedNames)
    editableItems.push({ name: flatName, content: item.content, priority: 1, editable: true, relPath: item.relPath })
    localFileMap[flatName] = {
      absPath: item.absPath,
      relPath: item.relPath,
      sha256: sha256(item.content),
      editable: true,
    }
  }

  if (editableItems.length + inlineItems.length > MAX_BRIDGE_FILES) {
    throw new Error(`Too many editable/inline files (${editableItems.length + inlineItems.length}); maximum is ${MAX_BRIDGE_FILES}`)
  }

  const tier1Bytes = [...editableItems, ...inlineItems].reduce((acc, f) => acc + Buffer.byteLength(f.content), 0)
  if (tier1Bytes > maxTotalBytes) {
    throw new Error(`Editable files alone (${(tier1Bytes / 1024).toFixed(1)} KB) exceed the ${(maxTotalBytes / 1024).toFixed(0)} KB delegate limit. Narrow editable_paths.`)
  }

  // Tier 2: High-signal generated evidence (loaded skills, git diff, media metrics, command outputs)
  const evidenceItems = []

  for (const skItem of packedSkills.items) {
    const name = allocateUniqueName(skItem.name, new Map(), usedNames)
    evidenceItems.push({ ...skItem, name })
  }

  if (includeGitDiff && realRoot) {
    const diffText = getGitDiffSnapshot(realRoot)
    if (diffText) {
      const name = allocateUniqueName('git_diff.patch', new Map(), usedNames)
      evidenceItems.push({ name, content: diffText, priority: 2, editable: false, volatile: true })
    }
  }

  let mediaProbed = []
  let mediaCacheHits = 0
  if (mediaPaths.length > 0 && realRoot) {
    const resolvedMedia = mediaPaths
      .map(p => resolveInsideWorkspace(realRoot, p, { allowMissing: false }).absPath)
      .sort()
    const probe = await probeMediaFiles(resolvedMedia, { timeoutMs: mediaTimeoutMs, cacheFile: mediaCacheFile })
    if (probe && probe.text) {
      mediaProbed = probe.probed
      mediaCacheHits = probe.cacheHits || 0
      const name = allocateUniqueName('media_metrics.txt', new Map(), usedNames)
      evidenceItems.push({ name, content: probe.text, priority: 2, editable: false, stable: true })
    }
  }

  for (let i = 0; i < commandOutputs.length; i++) {
    const co = commandOutputs[i]
    if (!co || typeof co.content !== 'string' || !co.content.trim()) continue
    const rawName = String(co.name || `command_output_${i + 1}.log`)
    const name = allocateUniqueName(rawName, new Map(), usedNames)
    evidenceItems.push({ name, content: co.content, priority: 2, editable: false, volatile: true })
  }

  if (includeRepoMap && realRoot) {
    const mapText = generateRepoMap(realRoot)
    const name = allocateUniqueName('repo_map.txt', new Map(), usedNames)
    evidenceItems.push({ name, content: mapText, priority: 3, editable: false, stable: true })
  }

  // Tier 3: Readonly files (bundle into context_bundle.txt if total slots would exceed 20)
  let bundledReadonlyCount = 0
  const fixedSlotCount = editableItems.length + inlineItems.length + evidenceItems.length
  const remainingSlots = Math.max(0, MAX_BRIDGE_FILES - fixedSlotCount)

  if (resolvedReadonly.length <= remainingSlots) {
    for (const item of resolvedReadonly) {
      const flatName = allocateUniqueName(item.relPath, baseCounts, usedNames)
      readonlyItems.push({ name: flatName, content: item.content, priority: 3, editable: false, relPath: item.relPath })
      localFileMap[flatName] = {
        absPath: item.absPath,
        relPath: item.relPath,
        sha256: sha256(item.content),
        editable: false,
      }
    }
  } else if (resolvedReadonly.length > 0) {
    const keepDirect = Math.max(0, remainingSlots - 1)
    for (let i = 0; i < keepDirect; i++) {
      const item = resolvedReadonly[i]
      const flatName = allocateUniqueName(item.relPath, baseCounts, usedNames)
      readonlyItems.push({ name: flatName, content: item.content, priority: 3, editable: false, relPath: item.relPath })
      localFileMap[flatName] = {
        absPath: item.absPath,
        relPath: item.relPath,
        sha256: sha256(item.content),
        editable: false,
      }
    }
    const toBundle = resolvedReadonly.slice(keepDirect)
    bundledReadonlyCount = toBundle.length
    const bundleText = toBundle
      .map(item => `=== FILE: ${item.relPath} ===\n${item.content.replace(/\n$/, '')}`)
      .join('\n\n') + '\n'
    const bundleName = allocateUniqueName('context_bundle.txt', new Map(), usedNames)
    readonlyItems.push({ name: bundleName, content: bundleText, priority: 3, editable: false })
  }

  // Assemble all items and enforce 500 KB total budget (never truncating Tier 1 editable files)
  const allItems = [...editableItems, ...inlineItems, ...evidenceItems, ...readonlyItems]
  const truncated = []

  const totalBytesOf = arr => arr.reduce((acc, f) => acc + Buffer.byteLength(f.content), 0)
  let currentBytes = totalBytesOf(allItems)

  if (currentBytes > maxTotalBytes) {
    const remainingBudget = Math.max(0, maxTotalBytes - tier1Bytes)
    const tier2 = allItems.filter(item => item.priority === 2 && !item.editable)
    const tier3 = allItems.filter(item => item.priority === 3 && !item.editable)
    const tier2Bytes = totalBytesOf(tier2)
    const tier3Bytes = totalBytesOf(tier3)

    // Reserve balanced budget so a single giant log (Tier 2) never starves repo_map / context_bundle (Tier 3)
    let tier2Budget = 0
    let tier3Budget = 0
    if (tier2.length && tier3.length) {
      const baseT2 = Math.floor(remainingBudget * 0.6)
      const baseT3 = remainingBudget - baseT2
      if (tier2Bytes <= baseT2) {
        tier2Budget = tier2Bytes
        tier3Budget = remainingBudget - tier2Budget
      } else if (tier3Bytes <= baseT3) {
        tier3Budget = tier3Bytes
        tier2Budget = remainingBudget - tier3Budget
      } else {
        tier2Budget = baseT2
        tier3Budget = baseT3
      }
    } else if (tier2.length) {
      tier2Budget = remainingBudget
    } else {
      tier3Budget = remainingBudget
    }

    const trimGroup = (group, groupBudget) => {
      const gBytes = totalBytesOf(group)
      if (gBytes <= groupBudget) return
      for (const item of group) {
        const itemBytes = Buffer.byteLength(item.content)
        const share = gBytes > 0 ? Math.floor((itemBytes / gBytes) * groupBudget) : 0
        if (share < itemBytes) {
          const res = truncateHeadTail(item.content, share)
          item.content = res.text
          truncated.push({ name: item.name, original_bytes: res.originalBytes, kept_bytes: res.keptBytes })
        }
      }
    }

    trimGroup(tier2, tier2Budget)
    trimGroup(tier3, tier3Budget)
    currentBytes = totalBytesOf(allItems)
  }

  // Order slots static-first -> editable -> volatile-last to maximize prompt prefix block cache alignment
  const stableEvidence = evidenceItems.filter(i => !i.volatile)
  const volatileEvidence = evidenceItems.filter(i => i.volatile)
  const orderedForCache = [
    ...readonlyItems,
    ...stableEvidence,
    ...editableItems,
    ...inlineItems,
    ...volatileEvidence,
  ]

  // Final safety drop if empty/tiny residual still slightly exceeds cap
  const keptItems = orderedForCache.filter(item => item.editable || item.content.length > 0)
  const finalFiles = keptItems.map(item => ({ name: item.name, content: item.content }))
  const sentFileHashes = {}
  for (const f of finalFiles) {
    sentFileHashes[f.name] = sha256(f.content)
  }
  const editableSlotNames = keptItems.filter(item => item.editable).map(item => item.name)
  const readonlySlotNames = keptItems.filter(item => !item.editable).map(item => item.name)
  const sourcePaths = [
    ...resolvedEditable.map(item => item.relPath),
    ...resolvedReadonly.map(item => item.relPath),
    ...inlineItems.map(item => item.name),
  ]

  const finalBytes = totalBytesOf(finalFiles)
  const packingReport = {
    workspace_root: realRoot,
    editable_count: editableItems.length,
    editable_dirs: editableDirPrefixes,
    readonly_count: resolvedReadonly.length,
    bundled_readonly_count: bundledReadonlyCount,
    sent_slots: finalFiles.length,
    total_bytes: finalBytes,
    total_kb: Math.round((finalBytes / 1024) * 10) / 10,
    included_git_diff: Boolean(includeGitDiff && evidenceItems.some(i => i.name.includes('git_diff'))),
    included_repo_map: Boolean(includeRepoMap && evidenceItems.some(i => i.name.includes('repo_map'))),
    media_probed: mediaProbed,
    media_cache_hits: mediaCacheHits,
    images_attached: imageItems.map(img => ({
      name: img.name,
      rel_path: img.relPath,
      kb: Math.round((img.bytes / 1024) * 10) / 10,
    })),
    skills_loaded: packedSkills.skillsLoaded,
    truncated,
  }

  return {
    files: finalFiles,
    imageItems,
    workspaceRoot: realRoot,
    localFileMap: (Object.keys(localFileMap).length || editableDirPrefixes.length) ? localFileMap : null,
    sentFileHashes: Object.keys(sentFileHashes).length ? sentFileHashes : null,
    editableSlotNames,
    editableDirPrefixes,
    readonlySlotNames,
    sourcePaths,
    skillNotice: packedSkills.skillNotice,
    packingReport,
  }
}

function buildDeltaReadonlyPayload({
  fullFiles = [],
  editableSlotNames = [],
  currentFileHashes = null,
  parentSentHashes = null,
  minDedupBytes = 512,
} = {}) {
  if (!parentSentHashes || typeof parentSentHashes !== 'object' || !Array.isArray(fullFiles) || fullFiles.length === 0) {
    return { files: fullFiles, dedupedNames: [], savedBytes: 0, cacheNotice: '' }
  }
  const deltaFiles = []
  const dedupedNames = []
  let savedBytes = 0

  for (const f of fullFiles) {
    const bytes = Buffer.byteLength(f.content || '')
    const curHash = (currentFileHashes && currentFileHashes[f.name]) || sha256(f.content || '')
    if (!isEditableName(f.name, editableSlotNames) && bytes >= minDedupBytes && parentSentHashes[f.name] === curHash) {
      dedupedNames.push(f.name)
      savedBytes += bytes
    } else {
      deltaFiles.push(f)
    }
  }

  if (dedupedNames.length === 0) {
    return { files: fullFiles, dedupedNames: [], savedBytes: 0, cacheNotice: '' }
  }

  const cacheNotice = [
    '',
    '[Thread Context Cache Hit]',
    `Unchanged read-only files already in this thread's earlier turn (verified identical SHA-256 on disk — use their full contents from earlier in this thread, including when briefing subagents): ${dedupedNames.join(', ')}`,
  ].join('\n')

  return {
    files: deltaFiles,
    dedupedNames,
    savedBytes,
    cacheNotice,
  }
}

module.exports = {
  resolveWorkspaceRoot,
  resolveInsideWorkspace,
  expandWorkspaceGlobs,
  getGitChangedPaths,
  generateRepoMap,
  getGitDiffSnapshot,
  truncateHeadTail,
  packWorkspaceContext,
  buildDeltaReadonlyPayload,
  sha256,
}
