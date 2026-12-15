'use strict'

/**
 * Single source of truth for workspace write-scope decisions.
 *
 * Before this module the "is this file editable?" question was answered in two
 * independent places: orchestrator's filterEditableChanges/buildWriteScopeNotice
 * (does a proposed change survive?) and context-packer's buildDeltaReadonlyPayload
 * (may a read-only file be deduped out of the re-send?). Both now share the name
 * membership rule defined here.
 *
 * Legacy compatibility (see docs: U01/U02 are UNKNOWN): the pre-existing runtime
 * behaviour is preserved verbatim unless a caller passes { strict: true }.
 *   readonly empty .... legacy allows every non-readonly change (UNRESTRICTED)
 *   editable empty .... legacy drops the editable constraint (UNRESTRICTED)
 * Strict mode applies the planned matrix instead:
 *   readonly empty .... editable still bounds the allow list
 *   editable empty .... no file may be written (NO_EDITABLE_FILES)
 */

const REASONS = Object.freeze({
  EDITABLE: 'EDITABLE',
  READ_ONLY: 'READ_ONLY',
  NOT_IN_SCOPE: 'NOT_IN_SCOPE',
  NO_EDITABLE_FILES: 'NO_EDITABLE_FILES',
  UNRESTRICTED: 'UNRESTRICTED',
})

function normalizeNames(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (item === null || item === undefined) continue
    const name = String(item)
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

function createWriteScope(editableSlotNames = [], readonlySlotNames = []) {
  return Object.freeze({
    editableSlotNames: Object.freeze(normalizeNames(editableSlotNames)),
    readonlySlotNames: Object.freeze(normalizeNames(readonlySlotNames)),
  })
}

function asScope(scopeOrEditable, readonlySlotNames) {
  if (scopeOrEditable && Array.isArray(scopeOrEditable.editableSlotNames)) return scopeOrEditable
  return createWriteScope(scopeOrEditable, readonlySlotNames)
}

/** Membership only: does this slot name belong to the user-editable set? */
function isEditableName(name, scopeOrEditable) {
  const scope = asScope(scopeOrEditable, [])
  return scope.editableSlotNames.includes(String(name))
}

function evaluateWriteScope(name, scopeOrEditable, { strict = false } = {}) {
  const scope = asScope(scopeOrEditable, [])
  const target = String(name)
  if (scope.readonlySlotNames.includes(target)) {
    return { allowed: false, reason: REASONS.READ_ONLY }
  }
  // Legacy: an empty readonly set means no write-scope restriction at all.
  if (!strict && scope.readonlySlotNames.length === 0) {
    return { allowed: true, reason: REASONS.UNRESTRICTED }
  }
  if (scope.editableSlotNames.length === 0) {
    return strict
      ? { allowed: false, reason: REASONS.NO_EDITABLE_FILES }
      : { allowed: true, reason: REASONS.UNRESTRICTED }
  }
  return scope.editableSlotNames.includes(target)
    ? { allowed: true, reason: REASONS.EDITABLE }
    : { allowed: false, reason: REASONS.NOT_IN_SCOPE }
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

function filterEditableChanges(changes = [], editableSlotNames = [], readonlySlotNames = [], options = {}) {
  if (!Array.isArray(changes) || changes.length === 0) {
    return { kept: [], ignoredReadonly: [] }
  }
  const strict = options && options.strict === true
  const scope = createWriteScope(editableSlotNames, readonlySlotNames)
  const kept = []
  const ignoredReadonly = []
  for (const change of changes) {
    const decision = evaluateWriteScope(change && change.name, scope, { strict })
    if (decision.allowed) kept.push(change)
    else ignoredReadonly.push(change && change.name)
  }
  return { kept, ignoredReadonly }
}

module.exports = {
  REASONS,
  createWriteScope,
  isEditableName,
  evaluateWriteScope,
  buildWriteScopeNotice,
  filterEditableChanges,
}
