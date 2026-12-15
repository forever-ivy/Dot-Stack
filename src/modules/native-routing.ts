/**
 * Type contracts for the pre-dispatch channel guard (src/native-routing.js).
 * Pure types only: no `node:*` imports (tsconfig.modules.json runs with types: []).
 */

export const NATIVE_ERROR_CODES = {
  QUOTA_EXHAUSTED: 'NATIVE_QUOTA_EXHAUSTED',
  AUTH: 'NATIVE_AUTH',
  REROUTED: 'NATIVE_REROUTED',
  TIMEOUT: 'NATIVE_TIMEOUT',
} as const

export type NativeErrorCode = (typeof NATIVE_ERROR_CODES)[keyof typeof NATIVE_ERROR_CODES]

export type ExecutionChannel = 'cloud' | 'local'

export interface FallbackVerdict {
  allowed: false
  reason: string
}

export interface ChannelResolution {
  ok: boolean
  channel: ExecutionChannel | null
  code: NativeErrorCode | null
  reason: string
  message: string
}

export interface NativeFailure {
  code: NativeErrorCode | null
  retryable: false
  message: string
  statusCode: number
}

export interface ChannelProbeResult {
  ok: boolean
  message?: string
  error?: string
  statusCode?: number
}

export type ChannelProbe = () => Promise<ChannelProbeResult> | ChannelProbeResult

export interface ChannelVerification {
  ok: boolean
  channel: ExecutionChannel
  verified: boolean
  code: NativeErrorCode | null
  message: string
}
