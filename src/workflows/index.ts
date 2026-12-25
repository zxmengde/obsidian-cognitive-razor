/**
 * Workflows module barrel exports.
 */

export {
  KeyedMutex,
  PROGRESS_THROTTLE_MS,
  QUEUE_STATE_RELATIVE_PATH,
  QUEUE_STATE_VERSION,
  TASK_HISTORY_LIMIT,
  TaskQueue,
  atomicWriteText,
} from "./queue";
export type {
  ClearTerminalOptions,
  EnqueueTaskInput,
  PersistedQueueState,
  PersistedTaskRecord,
  QueueQuarantineReason,
  RetryOptions,
  TaskExecutionContext,
  TaskExecutorFn,
  TaskQueueOptions,
} from "./queue";

export { CreateExpandWorkflow } from "./create-expand";
export type {
  CreateConfirmResult,
  CreateExpandDeps,
  ExpandConfirmItemResult,
  MergePromptContext,
  PatchPort,
  PromptBuilderPort,
  ReindexBatchResult,
  ReindexSingleResult,
  RendererPort,
  SchemaValidatorPort,
  VaultContextSnapshot,
  WriteStagePromptContext,
} from "./create-expand";

export {
  VerifyCardsWorkflow,
  applyPositionedCitations,
  computeCardsTargetPath,
  isSafeVaultPath,
  resolveCardsTaskConfig,
} from "./verify-cards";
export type {
  ApplyPatchesResult,
  StartCardsResult,
  VerifyCardsDeps,
} from "./verify-cards";

export {
  DuplicateMergeEngine,
  MERGE_DRAFTS_RELATIVE_DIR,
  MERGE_OPERATIONS_RELATIVE_PATH,
  MERGE_OPERATIONS_VERSION,
  analyzeMergeReview,
  mergeWorkflowId,
} from "./merge";
export type {
  DuplicateMergeDeps,
  MergeLineStatus,
  MergeReviewLine,
  MergeReviewReport,
  MergeSourceReview,
  StartMergeDraftResult,
} from "./merge";
