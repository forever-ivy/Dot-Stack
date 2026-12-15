/**
 * Type contracts for the token attribution layer (src/token-attribution.js).
 *
 * Pure types only: no `node:*` imports, because the module tsconfig runs with
 * `types: []` and the repo has no @types/node dependency.
 */

export interface AttributionTolerance {
  beforeMs: number
  afterMs: number
}

export type AttributionReason =
  | 'unique_job_window'
  | 'concurrent_overlap'
  | 'no_job_window'
  | 'non_delegate_channel'

export type JobOpenReason = 'job_still_open'

export interface AttributableJobLike {
  id: string
  status?: string | null
  startedAt?: string | null
  createdAt?: string | null
  finishedAt?: string | null
}

export interface AttributionEntryLike {
  key: string
  /** Epoch milliseconds of the upstream usage completion. */
  ts?: number
  channel?: string
  jobId?: string | null
  totalTokens?: number
}

export interface JobInterval {
  id: string
  status: string | null
  startTs: number
  endTs: number
  /** False when the job has no finishedAt yet (interval stays open to `now`). */
  finished: boolean
}

export interface EntryVerdict {
  jobId: string | null
  matchedJobIds: string[]
  concurrentJobs: number
  reason: AttributionReason
}

export interface JobAttribution {
  concurrent_jobs: number
  attributable: boolean
  reason: AttributionReason | JobOpenReason
}

export interface AttributionStats {
  total: number
  unique: number
  ambiguous: number
  unmatched: number
  non_delegate: number
  concurrent_max: number
  unique_tokens: number
  ambiguous_tokens: number
  unmatched_tokens: number
}

export interface AttributionResult {
  perEntry: Map<string, EntryVerdict>
  perJob: Map<string, string[]>
  jobAttribution: Map<string, JobAttribution>
  stats: AttributionStats
}

export interface AssignAttributionOptions {
  entries: AttributionEntryLike[]
  jobs: AttributableJobLike[]
  now?: number
  tolerance?: AttributionTolerance
}
