/**
 * Contract for the shared workspace write-scope policy (`src/write-scope.js`).
 * Types only: the runtime lives in JavaScript, this module never imports Node APIs.
 */

export interface WriteScope {
  readonly editableSlotNames: readonly string[]
  readonly readonlySlotNames: readonly string[]
}

export interface WriteScopeChange {
  name: string
  content?: string | null
}

export type WriteScopeReason =
  | 'EDITABLE'
  | 'READ_ONLY'
  | 'NOT_IN_SCOPE'
  | 'NO_EDITABLE_FILES'
  | 'UNRESTRICTED'

export interface WriteScopeDecision {
  allowed: boolean
  reason: WriteScopeReason
}

export interface WriteScopeEvaluateOptions {
  strict?: boolean
}

export interface FilteredChanges<T extends WriteScopeChange> {
  kept: T[]
  ignoredReadonly: string[]
}

export type CreateWriteScope = (
  editableSlotNames?: readonly string[],
  readonlySlotNames?: readonly string[]
) => WriteScope

export type IsEditableName = (
  name: unknown,
  scopeOrEditable?: WriteScope | readonly string[]
) => boolean

export type EvaluateWriteScope = (
  name: unknown,
  scopeOrEditable: WriteScope | readonly string[],
  options?: WriteScopeEvaluateOptions
) => WriteScopeDecision

export type BuildWriteScopeNotice = (
  editableSlotNames?: readonly string[],
  readonlySlotNames?: readonly string[]
) => string

export type FilterEditableChanges = <T extends WriteScopeChange>(
  changes?: readonly T[],
  editableSlotNames?: readonly string[],
  readonlySlotNames?: readonly string[],
  options?: WriteScopeEvaluateOptions
) => FilteredChanges<T>

export type WriteScopeReasons = Readonly<Record<WriteScopeReason, WriteScopeReason>>
