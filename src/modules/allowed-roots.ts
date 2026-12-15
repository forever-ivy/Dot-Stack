/**
 * Type contracts for the authorized-root gate (src/allowed-roots.js).
 *
 * Pure types only: this file must not import `node:*` because the module
 * tsconfig runs with `types: []` and has no @types/node available.
 */

export const ALLOWED_ROOT_ERROR_CODES = [
  'INVALID_ALLOWED_ROOT',
  'ROOT_NOT_FOUND',
  'ROOT_NOT_DIRECTORY',
  'ROOT_NOT_ALLOWED',
  'TARGET_OUTSIDE_ALLOWED_ROOT',
] as const

export type AllowedRootErrorCode = (typeof ALLOWED_ROOT_ERROR_CODES)[number]

/** Persisted setting shape: `null` means "not initialized yet". */
export type AllowedRoots = string[] | null

export interface AllowedRootsGate {
  ok: boolean
  code: AllowedRootErrorCode | null
  /** Canonical (realpath-resolved) workspace root, when resolvable. */
  root: string | null
  /** The authorized root that matched, if any. */
  allowedRoot: string | null
  /** Optional machine-readable failure explanation. */
  reason?: 'no_allowed_roots' | 'outside_workspace_root' | 'outside_allowed_root'
}

export interface WriteTargetGate extends AllowedRootsGate {
  /** Canonical target path, when resolvable. */
  target: string | null
}

export interface EffectiveAllowedRoots {
  allowedRoots: string[]
  /** True when the root set was adopted during this call (one-time bootstrap). */
  bootstrapped: boolean
}

export interface AllowedRootsStore {
  getAllowedRoots(): AllowedRoots
  setAllowedRoots(roots: AllowedRoots): AllowedRoots
}

export interface AllowedRootsModule {
  CODES: Record<AllowedRootErrorCode, AllowedRootErrorCode>
  resolveCanonicalPath(input: string): string
  normalizeAllowedRoots(list: string[] | null | undefined): AllowedRoots
  isPathWithinRoot(root: string, target: string): boolean
  authorizeWorkspaceRoot(rootPath: string, allowedRoots: AllowedRoots): AllowedRootsGate
  authorizeWriteTarget(workspaceRoot: string, targetPath: string, allowedRoots: AllowedRoots): WriteTargetGate
  authorizeAnyAllowedRoot(targetPath: string, allowedRoots: AllowedRoots): WriteTargetGate
  assertAuthorizedWorkspaceRoot(workspaceRoot: string, allowedRoots: AllowedRoots): string
  assertAuthorizedTarget(workspaceRoot: string, targetPath: string, allowedRoots: AllowedRoots): string
  assertWithinAnyAllowedRoot(targetPath: string, allowedRoots: AllowedRoots): WriteTargetGate
  resolveEffectiveAllowedRoots(workspaceRoot: string, store: AllowedRootsStore | null): EffectiveAllowedRoots
}
