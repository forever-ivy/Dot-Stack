/**
 * Contract for runtime capability probing (`src/capabilities.js`).
 * Types only: the runtime lives in JavaScript, this module never imports Node APIs.
 */

export type CapabilityName = 'cloud' | 'local' | 'gui'

export type CapabilityStatus = 'available' | 'unavailable' | 'unknown'

export type CapabilityEvidence =
  | 'configured'
  | 'verified'
  | 'not_configured'
  | 'permission_denied'
  | 'probe_failed'
  | 'unsupported'
  | 'not_probed'

export interface CapabilityResult {
  name: CapabilityName
  status: CapabilityStatus
  evidence: CapabilityEvidence
  checkedAt: string
  message?: string
  detail?: string
}

export interface CapabilitySnapshot {
  cloud: CapabilityResult
  local: CapabilityResult
  gui: CapabilityResult
  checkedAt: string
}

export type CapabilityProvider = () =>
  | Promise<Pick<CapabilityResult, 'status' | 'evidence'> & { message?: string; detail?: string }>
  | Pick<CapabilityResult, 'status' | 'evidence'> & { message?: string; detail?: string }

export interface CapabilityProviders {
  cloud?: CapabilityProvider | null
  local?: CapabilityProvider | null
  gui?: CapabilityProvider | null
}

export interface CapabilityOptions {
  timeoutMs?: number
  cacheTtlMs?: number
}

export interface CapabilityQuery {
  refresh?: boolean
}

export interface CapabilityService {
  getSnapshot(query?: CapabilityQuery): Promise<CapabilitySnapshot>
  invalidate(): void
}

export type CreateCapabilityService = (
  providers?: CapabilityProviders,
  options?: CapabilityOptions
) => CapabilityService

export type Probe = (
  provider?: CapabilityProvider | null,
  options?: { timeoutMs?: number }
) => Promise<CapabilityResult>

export type UnknownSnapshot = (message?: string) => CapabilitySnapshot
