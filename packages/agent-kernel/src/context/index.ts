export {
  CompactionEngine,
  compactSession,
  findSafeCompactionCut,
  shouldTriggerThresholdCompaction,
  estimateTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  planCompactionContinuation,
  DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  MAX_AUTOMATIC_COMPACTION_CONTINUATIONS,
  COMPACTION_CONTINUATION_PROMPT,
} from './compaction-engine.ts'
export {
  estimateContextMessageTokens,
  estimateProjectedContextTokens,
} from './context-usage.ts'
export type {
  TokenEstimator,
  CompactionCut,
  CompactSessionOptions,
  CompactSessionResult,
  CompactionNoopReason,
  CompactionContinuationTrigger,
  CompactionContinuationInput,
  CompactionContinuationPlan,
} from './compaction-engine.ts'
export {
  OutputRecoveryController,
  classifyRecoveryMessage,
  classifyCustomProjectedEntry,
  buildSelfInjectedDetails,
  SELF_INJECTED_PRODUCER,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  SELF_INJECTION_DETAILS_VERSION,
  MAX_OUTPUT_RECOVERIES,
  OUTPUT_RECOVERY_CONTINUATION_TRIGGER,
  OUTPUT_RECOVERY_INSTRUCTION,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
} from './output-recovery.ts'
export type {
  SelfInjectedDetails,
  OutputRecoveryEvaluateInput,
  OutputRecoveryDecision,
  OutputRecoveryRecoverDecision,
  OutputRecoverySkipDecision,
  OutputRecoveryControllerOptions,
} from './output-recovery.ts'
export { ContextPipeline, convertSelfInjectedMessages } from './context-pipeline.ts'
export type {
  ContextPipelineHooks,
  ContextPipelineOptions,
  PipelineHostContext,
  SanitizeImagesHook,
  InjectPersonaPrimerHook,
  ProjectInstructionHook,
  LiveCompactHook,
  LiveCompactHookInput,
  LiveCompactRunResult,
  SystemContextHookInput,
  SystemContextOverride,
  BuildContextInput,
  BuiltContext,
} from './context-pipeline.ts'
export { KernelSession, createKernelSession } from './kernel-session.ts'
export type {
  KernelCompactionOptions,
  KernelOutputRecoveryOptions,
  KernelSessionOptions,
  KernelSessionCompactOptions,
  KernelSessionRunResult,
} from './kernel-session.ts'
