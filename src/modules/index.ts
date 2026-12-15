/**
 * Public surface of the TypeScript module layer.
 *
 * Contracts are derived 1:1 from the existing CommonJS modules
 * (src/diff.js, src/subagent-parser.js, src/job-store.js) and are pinned by
 * test/modules/index.test.cjs, which asserts parity against the JS runtime.
 */

export {
  createUnifiedDiff,
  buildDiffsForChanges,
} from './diff.js'
export type { DiffOptions, DiffResult, FileSnapshot, FileChange } from './diff.js'

export {
  STRUCTURED_PROMPT_HINT,
  decoratePromptForSubagentReplies,
  parseSubagentReplies,
} from './subagent-parser.js'
export type {
  DecorateOptions,
  AgentMeta,
  SubagentReply,
  ParsedReplies,
} from './subagent-parser.js'

export { stripLargeFileContents } from './tool-args.js'
export type { FileMeta, StrippedToolArgs, ToolArgsLike } from './tool-args.js'
export type {
  WriteScope,
  WriteScopeChange,
  WriteScopeReason,
  WriteScopeDecision,
  WriteScopeEvaluateOptions,
  FilteredChanges,
  CreateWriteScope,
  IsEditableName,
  EvaluateWriteScope,
  BuildWriteScopeNotice,
  FilterEditableChanges,
  WriteScopeReasons,
} from './write-scope.js'
export type {
  CapabilityName,
  CapabilityStatus,
  CapabilityEvidence,
  CapabilityResult,
  CapabilitySnapshot,
  CapabilityProviders,
  CapabilityOptions,
  CapabilityQuery,
  CapabilityService,
} from './capabilities.js'
export type {
  AllowedRootErrorCode,
  AllowedRoots,
  AllowedRootsGate,
  AllowedRootsStore,
  AllowedRootsModule,
  EffectiveAllowedRoots,
  WriteTargetGate,
} from './allowed-roots.js'
export { ALLOWED_ROOT_ERROR_CODES } from './allowed-roots.js'
export type {
  AttributionTolerance,
  AttributionReason,
  AttributableJobLike,
  AttributionEntryLike,
  JobInterval,
  EntryVerdict,
  JobAttribution,
  AttributionStats,
  AttributionResult,
  AssignAttributionOptions,
} from './token-attribution.js'
export { NATIVE_ERROR_CODES } from './native-routing.js'
export type {
  NativeErrorCode,
  ExecutionChannel,
  FallbackVerdict,
  ChannelResolution,
  NativeFailure,
  ChannelProbeResult,
  ChannelProbe,
  ChannelVerification,
} from './native-routing.js'
