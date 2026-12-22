import type { App, TFile } from "obsidian";
import type { Result, TaskRecord, QueueStatus, QueueEventListener, DuplicatePair, ConfirmedConcept, DefinePreview, DuplicateMergeDraft, DuplicateMergeImpact, DuplicateMergePreview, DuplicateMergeOperation, LinkRepairPlan, DirectoryScheme } from "../types";
import type { TaskQueue } from "../core/task-queue";
import type { CreateOrchestrator } from "../core/create-orchestrator";
import type { VerifyOrchestrator } from "../core/verify-orchestrator";
import type { VerifyFixApplyResult, VerifyFixPlan, VerifyFixService } from "../core/verify-fix-service";
import type {
  AbstractCandidate,
  AbstractExpandPreview,
  AbstractPlan,
  ExpandOrchestrator,
  ExpandPlan,
  HierarchicalCandidate,
  HierarchicalPlan,
} from "../core/expand-orchestrator";
import { createRedlinkNotes, scanRedlinks, type RedlinkCandidate, type RedlinkCreateResult } from "../core/redlink-scanner";
import type { DuplicateManager } from "../core/duplicate-manager";
import type { WorkflowCoordinator } from "../core/workflow-coordinator";
import type { DuplicateMergeService } from "../core/duplicate-merge-service";
import type { MergeDraftGenerationService } from "../core/merge-draft-generation-service";

export interface QueueReadModel {
  status: QueueStatus;
  tasks: TaskRecord[];
}
export interface QueueApplication {
  getSnapshot(): QueueReadModel;
  subscribe(listener: QueueEventListener): () => void;
  pause(): Promise<Result<void>>;
  resume(): Promise<Result<void>>;
  retry(taskId: string): Promise<Result<boolean>>;
  retryUncertain(taskId: string): Promise<Result<boolean>>;
  cancel(taskId: string): Promise<Result<boolean>>;
  remove(taskId: string): Promise<Result<boolean>>;
  retryFailed(): Promise<Result<number>>;
  cancelAllActive(): Promise<Result<number>>;
  removeTerminal(): Promise<Result<number>>;
}

export interface CreateApplication {
  define(input: string, signal?: AbortSignal): Promise<Result<DefinePreview>>;
  confirm(concept: ConfirmedConcept, targetPathOverride?: string): Promise<Result<string>>;
}

export interface RedlinkApplication {
  /** 只读内存中的链接缓存，可在链接变化后随时重扫。 */
  scan(): RedlinkCandidate[];
  create(candidates: readonly RedlinkCandidate[]): Promise<Result<RedlinkCreateResult>>;
}

export interface VerifyApplication {
  start(filePath: string): Promise<Result<string>>;
  generateFix(filePath: string, signal?: AbortSignal): Promise<Result<VerifyFixPlan>>;
  generateRevision(filePath: string, instruction: string, signal?: AbortSignal): Promise<Result<VerifyFixPlan>>;
  applyFix(plan: VerifyFixPlan, selectedPatchIds: string[]): Promise<Result<VerifyFixApplyResult>>;
}

export interface CardsApplication {
  start(filePath: string): Promise<Result<string>>;
}

export interface ExpandApplication {
  prepare(file: TFile): Promise<Result<ExpandPlan>>;
  confirmHierarchical(plan: HierarchicalPlan, selected: HierarchicalCandidate[]): Promise<Result<{ started: number; failed: Array<{ name: string; message: string }> }>>;
  prepareAbstractPreview(plan: AbstractPlan, selected: AbstractCandidate[]): Promise<Result<AbstractExpandPreview>>;
  confirmAbstract(preview: AbstractExpandPreview, concept: ConfirmedConcept): Promise<Result<string>>;
}

export interface DuplicateApplication {
  getPendingPairs(): DuplicatePair[];
  subscribe(listener: (pairs: DuplicatePair[]) => void): () => void;
  dismiss(pairId: string): Promise<Result<void>>;
  getConceptName(cruid: string): string | null;
  getConceptPath(cruid: string): string | null;
  /** Read-only impact summary shown for confirmation before any merge work. */
  previewMergeImpact(pairId: string, canonicalNodeId: string): Promise<Result<DuplicateMergeImpact>>;
  startMerge(pairId: string, canonicalNodeId: string): Promise<Result<string>>;
  getMergeDraft(workflowId: string): Promise<Result<DuplicateMergePreview>>;
  findReadyMergeDraft(pairId: string): Promise<Result<DuplicateMergePreview | undefined>>;
  confirmMerge(draft: DuplicateMergeDraft, linkRepairPlan: LinkRepairPlan): Promise<Result<DuplicateMergeOperation>>;
  getRecoveryOperations(): DuplicateMergeOperation[];
  resumeMerge(operationId: string): Promise<Result<DuplicateMergeOperation>>;
  discardRecovery(operationId: string): Promise<Result<void>>;
}

export interface WorkflowApplication {
  discardWorkflow(workflowId: string): Promise<Result<void>>;
}

export interface SemanticIndexApplication {
  rebuildCurrentNote(filePath: string): Promise<Result<{ indexed: number; failed: number }>>;
}

interface WorkbenchApplicationDeps {
  app: App;
  getDirectoryScheme: () => DirectoryScheme;
  taskQueue: TaskQueue;
  createOrchestrator: CreateOrchestrator;
  verifyOrchestrator: VerifyOrchestrator;
  verifyFixService: VerifyFixService;
  expandOrchestrator: ExpandOrchestrator;
  duplicateManager: DuplicateManager;
  getConceptName: (cruid: string) => string | null;
  getConceptPath: (cruid: string) => string | null;
  rebuildSemanticNote: (filePath: string) => Promise<Result<{ indexed: number; failed: number }>>;
  generateCards: (filePath: string) => Promise<Result<string>>;
  workflowCoordinator: WorkflowCoordinator;
  duplicateMergeService: DuplicateMergeService;
  mergeDraftGeneration: MergeDraftGenerationService;
}

/**
 * Application boundary for the workbench. UI code receives commands and
 * read models only; queue/workflow/store ownership remains inside runtime.
 */
export class WorkbenchApplication {
  readonly queue: QueueApplication;
  readonly create: CreateApplication;
  readonly redlinks: RedlinkApplication;
  readonly verify: VerifyApplication;
  readonly cards: CardsApplication;
  readonly expand: ExpandApplication;
  readonly duplicates: DuplicateApplication;
  readonly workflow: WorkflowApplication;
  readonly semanticIndex: SemanticIndexApplication;

  constructor(private readonly deps: WorkbenchApplicationDeps) {
    this.queue = {
      getSnapshot: () => this.deps.taskQueue.getSnapshot(),
      subscribe: (listener) => this.deps.taskQueue.subscribe(listener),
      pause: () => this.deps.taskQueue.pauseDurably(),
      resume: () => this.deps.taskQueue.resumeDurably(),
      retry: (taskId) => this.deps.taskQueue.retryDurably(taskId),
      retryUncertain: (taskId) => this.deps.taskQueue.retryUncertainDurably(taskId),
      cancel: (taskId) => this.deps.taskQueue.cancelDurably(taskId),
      remove: (taskId) => this.deps.taskQueue.removeDurably(taskId),
      retryFailed: () => this.deps.taskQueue.retryFailedDurably(),
      cancelAllActive: () => this.deps.taskQueue.cancelAllActiveDurably(),
      removeTerminal: () => this.deps.taskQueue.removeTerminalDurably(),
    };

    this.create = {
      define: (input, signal) => this.deps.createOrchestrator.defineDirect(input, signal),
      confirm: (concept, targetPathOverride) => this.deps.createOrchestrator.confirmCreate(
        concept,
        targetPathOverride ? { targetPathOverride } : undefined,
      ),
    };

    this.redlinks = {
      scan: () => scanRedlinks({
        unresolvedLinks: this.deps.app.metadataCache.unresolvedLinks,
        directoryScheme: this.deps.getDirectoryScheme(),
        fileExists: (path) => this.deps.app.vault.getAbstractFileByPath(path) !== null,
      }),
      create: (candidates) => createRedlinkNotes(
        candidates,
        this.deps.getDirectoryScheme(),
        (concept, options) => this.deps.createOrchestrator.confirmCreate(concept, options),
      ),
    };

    this.cards = { start: (path) => this.deps.generateCards(path) };
    this.verify = {
      start: (filePath) => this.deps.verifyOrchestrator.startVerifyPipeline(filePath),
      generateFix: (filePath, signal) => this.deps.verifyFixService.generateFixPlan(filePath, signal),
      generateRevision: (filePath, instruction, signal) => this.deps.verifyFixService.generateRevisionPlan(filePath, instruction, signal),
      applyFix: (plan, selectedPatchIds) => this.deps.verifyFixService.applyFixPlan(plan, selectedPatchIds),
    };

    this.expand = {
      prepare: (file) => this.deps.expandOrchestrator.prepare(file),
      confirmHierarchical: (plan, selected) => this.deps.expandOrchestrator.confirmHierarchical(plan, selected),
      prepareAbstractPreview: (plan, selected) => this.deps.expandOrchestrator.prepareAbstractPreview(plan, selected),
      confirmAbstract: (preview, concept) => this.deps.expandOrchestrator.confirmAbstract(preview, concept),
    };

    this.duplicates = {
      getPendingPairs: () => this.deps.duplicateManager.getPendingPairs(),
      subscribe: (listener) => this.deps.duplicateManager.subscribe(listener),
      dismiss: (pairId) => this.deps.duplicateManager.markAsNonDuplicate(pairId),
      getConceptName: (cruid) => this.deps.getConceptName(cruid),
      getConceptPath: (cruid) => this.deps.getConceptPath(cruid),
      previewMergeImpact: (pairId, canonicalNodeId) => this.deps.duplicateMergeService.previewImpact(pairId, canonicalNodeId),
      startMerge: (pairId, canonicalNodeId) => this.deps.mergeDraftGeneration.start(pairId, canonicalNodeId),
      getMergeDraft: (id) => this.deps.mergeDraftGeneration.getDraft(id),
      findReadyMergeDraft: (pairId) => this.deps.mergeDraftGeneration.findReadyDraft(pairId),
      confirmMerge: (draft, plan) => this.deps.duplicateMergeService.confirmMerge(draft, plan),
      getRecoveryOperations: () => this.deps.duplicateMergeService.getRecoveryOperations(),
      resumeMerge: (id) => this.deps.duplicateMergeService.resumeMerge(id),
      discardRecovery: (id) => this.deps.duplicateMergeService.discardRecovery(id),
    };

    this.workflow = {
      discardWorkflow: (workflowId) => this.deps.workflowCoordinator.discardWorkflow(workflowId),
    };

    this.semanticIndex = {
      rebuildCurrentNote: (filePath) => this.deps.rebuildSemanticNote(filePath),
    };

  }
}
