/**
 * UI 与运行时之间的门面契约。
 * 仅依赖共享类型与 Obsidian 类型定义，不耦合任何 legacy 模块。
 */

import type { TFile } from "obsidian";
import type {
  CRType,
  ConfirmedConcept,
  DefinePreview,
  DuplicateMergeDraft,
  DuplicateMergeImpact,
  DuplicateMergeOperation,
  DuplicateMergePhase,
  DuplicateMergePreview,
  DuplicatePair,
  ExpandCandidate,
  NoteState,
  PatchPreviewItem,
  PluginSettings,
  ProviderConfig,
  ProviderProbeResult,
  QueueSnapshot,
  Result,
  TaskStageId,
  TaskType,
  VectorMaintenanceReport,
  VerifyIssue,
} from "../shared/types";
import type { DuplicateCategory } from "../shared/utils";

// ============================================================================
// 视图模型（View Models）
// ============================================================================

export interface ActiveNoteInfo {
  file: TFile;
  path: string;
  isKnowledgeNote: boolean;
  cruid?: string;
  title?: string;
  type?: CRType;
  status?: NoteState;
  raw?: string;
}

export interface TaskAvailability {
  available: boolean;
  reason?: string;
}

export interface ConfirmCreateResult {
  file: TFile;
  title: string;
}

export interface ExpandConfirmResult {
  succeeded: number;
  /** 没有新建、只更新了上级或链接的已有笔记数。 */
  updated: number;
  failed: Array<{ name: string; message: string }>;
}

export interface VerifyFixResult {
  expectedRaw: string;
  items: PatchPreviewItem[];
}

export interface PatchApplyResult {
  appliedCount: number;
  skippedCount: number;
}

export interface DuplicatePairView {
  pair: DuplicatePair;
  nameA: string;
  nameB: string;
  pathA: string;
  pathB: string;
  parentsA?: string[];
  parentsB?: string[];
  category?: DuplicateCategory;
  lexicalDuplicate?: boolean;
  recommendedCanonicalNodeId?: string;
  recommendedCanonicalReason?: string;
  draftStatus?: "generating" | "ready";
  draftTaskId?: string;
}

export interface MergeSourceLine {
  text: string;
  missing: boolean;
}

export interface MergeReviewResult {
  lines: MergeSourceLine[];
  missingLines: number;
  missingFacts: string[];
}

export interface MergeDraftStatus {
  state: "idle" | "generating" | "ready" | "failed" | "cancelled";
  taskId?: string;
  startedAt?: number;
  preview?: DuplicateMergePreview;
  errorMessage?: string;
}

export interface VectorActionResult {
  indexed: number;
  skipped: number;
  failed: number;
  removed?: number;
  message?: string;
}

export interface BackupResetResult {
  backupPath: string;
}

// ============================================================================
// 端口接口（由 src/runtime.ts 实现并注入视图层）
// ============================================================================

export interface SettingsPort {
  getSettings(): PluginSettings;
  updateSettings(patch: Partial<PluginSettings>): Promise<Result<PluginSettings>>;
  replaceSettings(next: PluginSettings): Promise<Result<PluginSettings>>;
  subscribeSettings(listener: (settings: PluginSettings) => void): () => void;
  probeProvider(provider: ProviderConfig, modelOverride?: string): Promise<ProviderProbeResult>;
  exportPublicSettings(): Record<string, unknown>;
  backupAndReset(): Promise<Result<BackupResetResult>>;
  scanVectorMaintenance(): Promise<Result<VectorMaintenanceReport>>;
  rebuildVectors(): Promise<Result<VectorActionResult>>;
  backfillVectors(): Promise<Result<VectorActionResult>>;
  cleanupLegacyVectors(): Promise<Result<VectorActionResult>>;
  reindexSingleNote(notePath: string): Promise<Result<VectorActionResult>>;
}

export interface WorkbenchPort {
  // 概念定义与创建
  defineConcept(input: string, signal?: AbortSignal): Promise<Result<DefinePreview>>;
  confirmCreate(concept: ConfirmedConcept): Promise<Result<ConfirmCreateResult>>;

  // 当前笔记信息与动作
  getActiveFile?(): TFile | null;
  getNoteInfo(file: TFile): Promise<ActiveNoteInfo>;
  subscribeActiveFile?(listener: (file: TFile | null) => void): () => void;
  subscribeNotesChange?(listener: () => void): () => void;
  subscribeSettings?(listener: () => void): () => void;
  openFile?(path: string): Promise<void>;
  openSettings?(): void;

  // 拓展
  getExpandCandidates(file: TFile): Promise<Result<ExpandCandidate[]>>;
  confirmExpand(candidates: ExpandCandidate[]): Promise<Result<ExpandConfirmResult>>;

  // 事实核查与局部修改
  getVerifyIssues(file: TFile): Promise<VerifyIssue[]>;
  toggleVerifyIssue(file: TFile, idx: number, checked: boolean): Promise<Result<void>>;
  jumpToVerifyIssue?(file: TFile, issue: VerifyIssue): Promise<void>;
  generateVerifyFix(file: TFile, issues: VerifyIssue[]): Promise<Result<VerifyFixResult>>;
  generateRevise(file: TFile, instruction: string): Promise<Result<VerifyFixResult>>;
  applyPatches(
    file: TFile,
    expectedRaw: string,
    items: PatchPreviewItem[],
    markVerifyIndices?: number[],
  ): Promise<Result<PatchApplyResult>>;
  startVerify(file: TFile): Promise<Result<void>>;

  // 记忆卡片
  startCards(file: TFile): Promise<Result<void>>;

  // 任务队列
  getQueueSnapshot(): QueueSnapshot;
  subscribeQueue(listener: (snapshot: QueueSnapshot) => void): () => void;
  pauseQueue(): Promise<void> | void;
  resumeQueue(): Promise<void> | void;
  resumeStage?(stageId: TaskStageId): Promise<void> | void;
  cancelTask(id: string): Promise<Result<void>>;
  retryTask(id: string, confirmUncertain?: boolean): Promise<Result<void>>;
  retryAllFailed(): Promise<Result<number>>;
  removeTask(id: string): Promise<Result<void>>;
  clearTerminalTasks(): Promise<Result<number>>;

  // 重复检测、合并与恢复
  getPendingDuplicates(): DuplicatePairView[];
  subscribeDuplicates(listener: () => void): () => void;
  dismissDuplicate(pairId: string): Promise<Result<void>>;
  dismissDuplicates?(pairIds: readonly string[]): Promise<Result<number>>;
  previewMergeImpact(pairId: string, canonicalNodeId?: string): Promise<Result<DuplicateMergeImpact>>;
  startMergeDraft(pairId: string, canonicalNodeId: string): Promise<Result<{ taskId: string }>>;
  getMergeDraft(pairId: string): MergeDraftStatus;
  analyzeMergeReview(sourceContent: string, draftBody: string): MergeReviewResult;
  confirmMerge(
    pairId: string,
    preview: DuplicateMergePreview,
    editedDraft: DuplicateMergeDraft,
    onPhase?: (phase: DuplicateMergePhase) => void,
  ): Promise<Result<DuplicateMergeOperation>>;
  getRecoveryOperations(): DuplicateMergeOperation[];
  resumeMerge(operationId: string): Promise<Result<DuplicateMergeOperation>>;
  discardRecovery(operationId: string): Promise<Result<void>>;

  // 可用性检查
  getTaskAvailability(taskType: TaskType): TaskAvailability;
}
