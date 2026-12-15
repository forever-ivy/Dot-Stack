'use strict'

const fs = require('node:fs')
const path = require('node:path')

const CODES = Object.freeze({
  INVALID_ALLOWED_ROOT: 'INVALID_ALLOWED_ROOT',
  ROOT_NOT_FOUND: 'ROOT_NOT_FOUND',
  ROOT_NOT_DIRECTORY: 'ROOT_NOT_DIRECTORY',
  ROOT_NOT_ALLOWED: 'ROOT_NOT_ALLOWED',
  TARGET_OUTSIDE_ALLOWED_ROOT: 'TARGET_OUTSIDE_ALLOWED_ROOT',
})

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32'

function makeScopeError(code, message, details) {
  const err = new Error(message)
  err.code = code
  if (details && typeof details === 'object') Object.assign(err, details)
  return err
}

// Resolve a path to its canonical form. Missing tails are kept and resolved
// against the nearest existing ancestor, so a not-yet-created target still
// compares correctly across symlinked prefixes (e.g. /var -> /private/var).
function resolveCanonicalPath(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw makeScopeError(CODES.INVALID_ALLOWED_ROOT, 'Path must be a non-empty string')
  }
  const abs = path.resolve(input.trim())
  const tail = []
  let cur = abs
  for (;;) {
    try {
      const real = fs.realpathSync(cur)
      return tail.length === 0 ? real : path.join(real, ...tail)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      tail.unshift(path.basename(cur))
      cur = parent
    }
  }
}

function normalizeAllowedRoots(list) {
  if (list === null || list === undefined) return null
  if (!Array.isArray(list)) {
    throw makeScopeError(CODES.INVALID_ALLOWED_ROOT, 'allowed_roots must be null or an array of directory paths')
  }
  const out = []
  const seen = new Set()
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw makeScopeError(CODES.INVALID_ALLOWED_ROOT, `Invalid allowed_roots entry: ${JSON.stringify(raw)}`)
    }
    const canonical = resolveCanonicalPath(raw)
    const key = CASE_INSENSITIVE ? canonical.toLowerCase() : canonical
    if (seen.has(key)) continue
    seen.add(key)
    out.push(canonical)
  }
  return out
}

function samePath(a, b) {
  if (CASE_INSENSITIVE) return a.toLowerCase() === b.toLowerCase()
  return a === b
}

function isPathWithinRoot(root, target) {
  if (typeof root !== 'string' || root.trim() === '') return false
  if (typeof target !== 'string' || target.trim() === '') return false
  let canonicalRoot
  let canonicalTarget
  try {
    canonicalRoot = resolveCanonicalPath(root)
    canonicalTarget = resolveCanonicalPath(target)
  } catch {
    return false
  }
  if (samePath(canonicalRoot, canonicalTarget)) return true
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep
  if (CASE_INSENSITIVE) return canonicalTarget.toLowerCase().startsWith(prefix.toLowerCase())
  return canonicalTarget.startsWith(prefix)
}

function authorizeWorkspaceRoot(rootPath, allowedRoots) {
  const roots = Array.isArray(allowedRoots) ? allowedRoots : []
  if (roots.length === 0) {
    return { ok: false, code: CODES.ROOT_NOT_ALLOWED, root: null, allowedRoot: null, reason: 'no_allowed_roots' }
  }
  let root
  try {
    root = resolveCanonicalPath(rootPath)
  } catch (err) {
    return { ok: false, code: err.code || CODES.INVALID_ALLOWED_ROOT, root: null, allowedRoot: null }
  }
  let stat
  try {
    stat = fs.statSync(root)
  } catch {
    return { ok: false, code: CODES.ROOT_NOT_FOUND, root, allowedRoot: null }
  }
  if (!stat.isDirectory()) {
    return { ok: false, code: CODES.ROOT_NOT_DIRECTORY, root, allowedRoot: null }
  }
  const matched = roots.find((candidate) => isPathWithinRoot(candidate, root)) || null
  if (!matched) {
    return { ok: false, code: CODES.ROOT_NOT_ALLOWED, root, allowedRoot: null }
  }
  return { ok: true, code: null, root, allowedRoot: matched }
}

function authorizeWriteTarget(workspaceRoot, targetPath, allowedRoots) {
  const workspace = authorizeWorkspaceRoot(workspaceRoot, allowedRoots)
  if (!workspace.ok) return workspace
  let target
  try {
    target = resolveCanonicalPath(targetPath)
  } catch {
    return { ok: false, code: CODES.TARGET_OUTSIDE_ALLOWED_ROOT, root: workspace.root, target: null, allowedRoot: workspace.allowedRoot }
  }
  if (!isPathWithinRoot(workspace.root, target)) {
    return {
      ok: false,
      code: CODES.TARGET_OUTSIDE_ALLOWED_ROOT,
      root: workspace.root,
      target,
      allowedRoot: workspace.allowedRoot,
      reason: 'outside_workspace_root',
    }
  }
  const inAllowed = isPathWithinRoot(workspace.allowedRoot, target)
  if (!inAllowed) {
    return {
      ok: false,
      code: CODES.TARGET_OUTSIDE_ALLOWED_ROOT,
      root: workspace.root,
      target,
      allowedRoot: workspace.allowedRoot,
      reason: 'outside_allowed_root',
    }
  }
  return { ok: true, code: null, root: workspace.root, target, allowedRoot: workspace.allowedRoot }
}

function authorizeAnyAllowedRoot(targetPath, allowedRoots) {
  const roots = Array.isArray(allowedRoots) ? allowedRoots : []
  if (roots.length === 0) {
    return { ok: false, code: CODES.ROOT_NOT_ALLOWED, target: null, allowedRoot: null, reason: 'no_allowed_roots' }
  }
  let target
  try {
    target = resolveCanonicalPath(targetPath)
  } catch (err) {
    return { ok: false, code: err.code || CODES.INVALID_ALLOWED_ROOT, target: null, allowedRoot: null }
  }
  const matched = roots.find((candidate) => isPathWithinRoot(candidate, target)) || null
  if (!matched) {
    return { ok: false, code: CODES.TARGET_OUTSIDE_ALLOWED_ROOT, target, allowedRoot: null }
  }
  return { ok: true, code: null, target, allowedRoot: matched }
}

function assertWithinAnyAllowedRoot(targetPath, allowedRoots) {
  const verdict = authorizeAnyAllowedRoot(targetPath, allowedRoots)
  if (verdict.ok) return verdict
  throw makeScopeError(
    verdict.code,
    `Refusing to write ${verdict.target || targetPath}: outside every authorized root (${verdict.code})`,
    { target: verdict.target, allowedRoots: Array.isArray(allowedRoots) ? allowedRoots.slice() : [] },
  )
}

function assertAuthorizedWorkspaceRoot(workspaceRoot, allowedRoots) {
  const verdict = authorizeWorkspaceRoot(workspaceRoot, allowedRoots)
  if (verdict.ok) return verdict.root
  throw makeScopeError(
    verdict.code,
    `Workspace root is not authorized (${verdict.code})${verdict.root ? `: ${verdict.root}` : ''}. Authorized roots: ${(Array.isArray(allowedRoots) ? allowedRoots : []).join(', ') || '(none)'}`,
    { root: verdict.root, allowedRoots: Array.isArray(allowedRoots) ? allowedRoots.slice() : [] },
  )
}

function assertAuthorizedTarget(workspaceRoot, targetPath, allowedRoots) {
  const verdict = authorizeWriteTarget(workspaceRoot, targetPath, allowedRoots)
  if (verdict.ok) return verdict.target
  throw makeScopeError(
    verdict.code,
    `Refusing to write ${verdict.target || targetPath}: not inside authorized workspace root (${verdict.code})`,
    { root: verdict.root, target: verdict.target, allowedRoots: Array.isArray(allowedRoots) ? allowedRoots.slice() : [] },
  )
}

// One-time adoption: when the store has no allowed roots yet, the first apply/
// revert target becomes the initial authorized root and is persisted. After
// that the persisted set is authoritative and new roots must be added explicitly.
function resolveEffectiveAllowedRoots(workspaceRoot, store) {
  const read = store && typeof store.getAllowedRoots === 'function' ? store.getAllowedRoots() : null
  if (Array.isArray(read) && read.length > 0) {
    return { allowedRoots: read.slice(), bootstrapped: false }
  }
  const canonical = resolveCanonicalPath(workspaceRoot)
  const adopted = [canonical]
  if (store && typeof store.setAllowedRoots === 'function') {
    const persisted = store.setAllowedRoots(adopted)
    if (Array.isArray(persisted) && persisted.length > 0) {
      return { allowedRoots: persisted.slice(), bootstrapped: true }
    }
  }
  return { allowedRoots: adopted, bootstrapped: true }
}

module.exports = {
  CODES,
  resolveCanonicalPath,
  normalizeAllowedRoots,
  isPathWithinRoot,
  authorizeWorkspaceRoot,
  authorizeWriteTarget,
  authorizeAnyAllowedRoot,
  assertAuthorizedWorkspaceRoot,
  assertAuthorizedTarget,
  assertWithinAnyAllowedRoot,
  resolveEffectiveAllowedRoots,
}
