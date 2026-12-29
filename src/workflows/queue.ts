/**
 * Persistent parallel-capable TaskQueue.
 *
 * Scheduling metadata is persisted to `<pluginDir>/data/queue-state.json`
 * (`version: "1.0.0"`, compatible with v1). Raw payloads and live progress
 * text stay in memory only, and are cleared once a task completes or cancels.
 * After a restart executors rebuild a missing payload from the current notes.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getStageRole } from "../shared/stages";
import { TASK_STAGE_IDS } from "../shared/types";
import type {
  CRType,
  ILogger,
  ISettingsStore,
  QueueSnapshot,
  Result,
  TaskError,
  TaskFailureKind,
  TaskRecord,
  TaskStageId,
  TaskState,
} from "../shared/types";
import { err, generateUuid, ok } from "../shared/utils";

export const QUEUE_STATE_VERSION = "1.0.0" as const;
export const QUEUE_STATE_RELATIVE_PATH = path.join("data", "queue-state.json");
export const PROGRESS_THROTTLE_MS = 150;
export const TASK_HISTORY_LIMIT = 200;

const SIDE_TASK_STAGES: ReadonlySet<TaskStageId> = new Set([
  "tag",
  "cards",
  "verify",
  "merge",
]);

const VALID_STATES: ReadonlySet<TaskState> = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const VALID_STAGE_IDS: ReadonlySet<string> = new Set(TASK_STAGE_IDS);
const ALLOWED_UPSTREAM_STATUSES = new Set([408, 502, 503, 504, 524]);

const PERSISTED_TASK_ALLOWED_KEYS = new Set([
  "id",
  "workflowId",
  "nodeId",
  "stageId",
  "state",
  "queueOrder",
  "noteTitle",
  "filePath",
  "conceptType",
  "createdAt",
  "updatedAt",
  "startedAt",
  "finishedAt",
  "attempt",
  "error",
  "resultPendingCommit",
]);

export interface PersistedTaskRecord {
  id: string;
  workflowId: string;
  nodeId: string;
  stageId: TaskStageId;
  state: TaskState;
  queueOrder: number;
  noteTitle?: string;
  filePath?: string;
  conceptType?: CRType;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  attempt: number;
  error?: TaskError & { stage?: string };
  resultPendingCommit?: true;
}

export interface PersistedQueueState {
  version: typeof QUEUE_STATE_VERSION;
  paused: boolean;
  pausedStages?: TaskStageId[];
  nextQueueOrder: number;
  tasks: PersistedTaskRecord[];
}

export type QueueQuarantineReason =
  | "invalid-json"
  | "unsupported-schema"
  | "invalid-schema"
  | "unreadable"
  | "duplicate-active-stage";

export interface EnqueueTaskInput {
  workflowId?: string;
  nodeId: string;
  stageId: TaskStageId;
  noteTitle?: string;
  filePath?: string;
  conceptType?: CRType;
  payload?: Record<string, unknown>;
}

export interface RetryOptions {
  confirmUncertain?: boolean;
}

export interface ResumeOptions {
  preserveCooldowns?: boolean;
}

export interface ClearTerminalOptions {
  includeFailed?: boolean;
}

export interface TaskExecutionContext {
  signal: AbortSignal;
  updateProgress: (text: string) => void;
  acquireFileLock: (key: string) => Promise<() => void>;
}

export type TaskExecutorFn = (
  task: TaskRecord,
  context: TaskExecutionContext,
) => Promise<Result<void>>;

export interface TaskQueueOptions {
  pluginDir: string;
  settingsStore: ISettingsStore;
  logger: ILogger;
  progressThrottleMs?: number;
  historyLimit?: number;
  onTaskCancelled?: (task: TaskRecord) => Promise<void> | void;
  onTaskFailed?: (task: TaskRecord, error: TaskError) => Promise<void> | void;
  onRateLimitPause?: (stageId: TaskStageId, consecutiveCount: number) => Promise<void> | void;
}

const RATE_LIMIT_BASE_COOLDOWN_MS = 15_000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 60_000;
const RATE_LIMIT_PAUSE_THRESHOLD = 3;

function extractRetryAfterMs(error: { details?: unknown }): number {
  const details = error.details as { retryAfterMs?: unknown } | undefined;
  const raw = details?.retryAfterMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** 原子写入 UTF-8 文件：先写同目录临时文件，再 rename 覆盖目标。 */
export async function atomicWriteText(filePath: string, content: string): Promise<Result<void>> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${generateUuid()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, content, "utf8");
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rename(tmpPath, filePath);
        return ok(undefined);
      } catch (cause) {
        lastError = cause;
        const code = (cause as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
          await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
          continue;
        }
        break;
      }
    }
    await unlink(tmpPath).catch(() => undefined);
    return err("E303_STORAGE_ERROR", `写入文件失败: ${filePath}`, lastError);
  } catch (cause) {
    await unlink(tmpPath).catch(() => undefined);
    return err("E303_STORAGE_ERROR", `写入文件失败: ${filePath}`, cause);
  }
}

/** 按路径或节点标识串行化异步临界区，防止并发写入同一篇笔记。 */
export class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<() => void> {
    const normalized = key.trim().toLowerCase();
    const previous = this.chains.get(normalized) ?? Promise.resolve();
    let releaseFn!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    const next = previous.then(() => gate, () => gate);
    this.chains.set(normalized, next);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseFn();
      if (this.chains.get(normalized) === next) {
        this.chains.delete(normalized);
      }
    };
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSafeTaskError(value: unknown): value is TaskError & { stage?: string } {
  if (!isRecord(value)) return false;
  return (
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    (value.kind === "known" || value.kind === "uncertain") &&
    (value.stage === undefined || typeof value.stage === "string") &&
    (value.upstreamStatus === undefined ||
      (typeof value.upstreamStatus === "number" && ALLOWED_UPSTREAM_STATUSES.has(value.upstreamStatus))) &&
    (value.requestTimeoutMs === undefined ||
      (Number.isSafeInteger(value.requestTimeoutMs) && (value.requestTimeoutMs as number) > 0)) &&
    (value.providerAttempts === undefined ||
      (Number.isSafeInteger(value.providerAttempts) && (value.providerAttempts as number) > 0))
  );
}

function isValidPersistedTask(value: unknown): value is PersistedTaskRecord {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((key) => !PERSISTED_TASK_ALLOWED_KEYS.has(key))) return false;
  if (
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.workflowId !== "string" ||
    !value.workflowId ||
    typeof value.nodeId !== "string" ||
    !value.nodeId ||
    typeof value.stageId !== "string" ||
    !VALID_STAGE_IDS.has(value.stageId) ||
    typeof value.state !== "string" ||
    !VALID_STATES.has(value.state as TaskState) ||
    !Number.isSafeInteger(value.queueOrder) ||
    (value.queueOrder as number) < 1 ||
    !Number.isFinite(value.createdAt) ||
    !Number.isFinite(value.updatedAt) ||
    !Number.isSafeInteger(value.attempt) ||
    (value.attempt as number) < 1
  ) {
    return false;
  }
  if (value.noteTitle !== undefined && typeof value.noteTitle !== "string") return false;
  if (value.filePath !== undefined && typeof value.filePath !== "string") return false;
  if (value.conceptType !== undefined && typeof value.conceptType !== "string") return false;
  if (value.startedAt !== undefined && !Number.isFinite(value.startedAt)) return false;
  if (value.finishedAt !== undefined && !Number.isFinite(value.finishedAt)) return false;
  if (value.error !== undefined && !isSafeTaskError(value.error)) return false;
  if (value.resultPendingCommit !== undefined && value.resultPendingCommit !== true) return false;
  return true;
}

function isValidPersistedState(value: unknown): value is PersistedQueueState {
  if (!isRecord(value)) return false;
  const allowedKeys = new Set(["version", "paused", "pausedStages", "nextQueueOrder", "tasks"]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return false;
  const pausedStagesValid =
    value.pausedStages === undefined ||
    (Array.isArray(value.pausedStages) &&
      value.pausedStages.every((s) => typeof s === "string" && VALID_STAGE_IDS.has(s)));
  return (
    value.version === QUEUE_STATE_VERSION &&
    typeof value.paused === "boolean" &&
    pausedStagesValid &&
    Number.isSafeInteger(value.nextQueueOrder) &&
    (value.nextQueueOrder as number) >= 1 &&
    Array.isArray(value.tasks) &&
    value.tasks.every(isValidPersistedTask)
  );
}

function findQueueAmbiguity(tasks: PersistedTaskRecord[]): QueueQuarantineReason | undefined {
  const seenIds = new Set<string>();
  const activeStages = new Set<string>();
  for (const task of tasks) {
    if (seenIds.has(task.id)) return "invalid-schema";
    seenIds.add(task.id);
    if (task.state !== "pending" && task.state !== "running") continue;
    const key = `${task.workflowId}\u0000${task.stageId}`;
    if (activeStages.has(key)) return "duplicate-active-stage";
    activeStages.add(key);
  }
  return undefined;
}

function isSideTask(stageId: TaskStageId): boolean {
  return SIDE_TASK_STAGES.has(stageId);
}

function normalizeConcurrency(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function normalizeResourceKey(task: Pick<TaskRecord, "nodeId" | "filePath">): string {
  return (task.filePath?.trim() || task.nodeId).toLowerCase();
}

function cloneTaskForSnapshot(task: TaskRecord): TaskRecord {
  const copy: TaskRecord = {
    id: task.id,
    workflowId: task.workflowId,
    nodeId: task.nodeId,
    stageId: task.stageId,
    queueOrder: task.queueOrder,
    state: task.state,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    attempt: task.attempt,
  };
  if (task.noteTitle !== undefined) copy.noteTitle = task.noteTitle;
  if (task.filePath !== undefined) copy.filePath = task.filePath;
  if (task.conceptType !== undefined) copy.conceptType = task.conceptType;
  if (task.startedAt !== undefined) copy.startedAt = task.startedAt;
  if (task.finishedAt !== undefined) copy.finishedAt = task.finishedAt;
  if (task.error !== undefined) copy.error = { ...task.error };
  if (task.progressText !== undefined) copy.progressText = task.progressText;
  if (task.resultPendingCommit) copy.resultPendingCommit = true;
  return copy;
}

function toPersistedTask(task: TaskRecord): PersistedTaskRecord {
  const out: PersistedTaskRecord = {
    id: task.id,
    workflowId: task.workflowId,
    nodeId: task.nodeId,
    stageId: task.stageId,
    state: task.state,
    queueOrder: task.queueOrder,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    attempt: task.attempt,
  };
  if (task.noteTitle !== undefined) out.noteTitle = task.noteTitle;
  if (task.filePath !== undefined) out.filePath = task.filePath;
  if (task.conceptType !== undefined) out.conceptType = task.conceptType;
  if (task.startedAt !== undefined) out.startedAt = task.startedAt;
  if (task.finishedAt !== undefined) out.finishedAt = task.finishedAt;
  if (task.error !== undefined) out.error = { ...task.error };
  if (task.resultPendingCommit) out.resultPendingCommit = true;
  return out;
}

function extractFailureKind(error: { code: string; kind?: TaskFailureKind }): TaskFailureKind {
  if (error.kind) return error.kind;
  if (error.code === "E206_PROVIDER_REQUEST_UNCERTAIN" || error.code === "E205_TIMEOUT") {
    return "uncertain";
  }
  return "known";
}

export class TaskQueue {
  private readonly statePath: string;
  private readonly logger: ILogger;
  private readonly settingsStore: ISettingsStore;
  private readonly progressThrottleMs: number;
  private readonly historyLimit: number;
  private readonly fileMutex = new KeyedMutex();
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly unknownTasks: Record<string, unknown>[] = [];
  private readonly executors = new Map<TaskStageId | "default", TaskExecutorFn>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runningSideIds = new Set<string>();
  private readonly runningPrimaryIds = new Set<string>();
  private readonly runningPromises = new Set<Promise<void>>();
  private readonly listeners = new Set<(snapshot: QueueSnapshot) => void>();
  private readonly onTaskCancelled?: TaskQueueOptions["onTaskCancelled"];
  private readonly onTaskFailed?: TaskQueueOptions["onTaskFailed"];
  private readonly onRateLimitPause?: TaskQueueOptions["onRateLimitPause"];
  private readonly stageRateLimitCounts = new Map<TaskStageId, number>();
  private readonly stageCooldownUntil = new Map<TaskStageId, number>();
  private readonly stageCooldownTimers = new Map<TaskStageId, ReturnType<typeof setTimeout>>();
  private readonly pausedStages = new Set<TaskStageId>();

  private paused = false;
  private nextQueueOrder = 1;
  private concurrency: number;
  private initialized = false;
  private disposed = false;
  private quarantineReason?: QueueQuarantineReason;
  private persistChain: Promise<void> = Promise.resolve();
  private lastProgressNotifyAt = 0;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private unsubscribeSettings: () => void;

  constructor(options: TaskQueueOptions) {
    this.statePath = path.join(options.pluginDir, QUEUE_STATE_RELATIVE_PATH);
    this.settingsStore = options.settingsStore;
    this.logger = options.logger;
    this.progressThrottleMs = options.progressThrottleMs ?? PROGRESS_THROTTLE_MS;
    this.historyLimit = options.historyLimit ?? TASK_HISTORY_LIMIT;
    this.onTaskCancelled = options.onTaskCancelled;
    this.onTaskFailed = options.onTaskFailed;
    this.onRateLimitPause = options.onRateLimitPause;
    this.concurrency = normalizeConcurrency(this.settingsStore.getSettings().concurrency);
    this.unsubscribeSettings = this.settingsStore.subscribe((settings) => {
      const next = normalizeConcurrency(settings.concurrency);
      if (next !== this.concurrency) {
        this.concurrency = next;
        this.schedule();
      }
    });
  }

  /** 注册指定阶段或默认执行器。 */
  setExecutor(executor: TaskExecutorFn): void {
    this.executors.set("default", executor);
    this.schedule();
  }

  registerExecutor(stageId: TaskStageId, executor: TaskExecutorFn): void {
    this.executors.set(stageId, executor);
    this.schedule();
  }

  /** 获取按路径/节点串行化的锁，供工作流直接复用。 */
  acquireFileLock(key: string): Promise<() => void> {
    return this.fileMutex.acquire(key);
  }

  getQuarantineReason(): QueueQuarantineReason | undefined {
    return this.quarantineReason;
  }

  /** 从磁盘恢复调度状态；损坏文件只隔离不覆盖；running 任务标为 interrupted。 */
  async initialize(): Promise<Result<void>> {
    if (this.initialized) return ok(undefined);
    this.initialized = true;
    let raw: string;
    try {
      raw = await readFile(this.statePath, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") {
        return ok(undefined);
      }
      this.quarantineReason = "unreadable";
      this.logger.warn("TaskQueue", "队列状态文件不可读，已隔离并停止写入", {
        path: this.statePath,
        cause: String(cause),
      });
      return err(
        "E310_INVALID_STATE",
        "队列文件损坏、不可读或版本不兼容，已保留原文件并停止恢复以避免重复请求",
        { reason: this.quarantineReason },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.quarantineReason = "invalid-json";
      this.logger.warn("TaskQueue", "队列状态文件 JSON 损坏，已隔离并保留原文件", {
        path: this.statePath,
      });
      return err(
        "E310_INVALID_STATE",
        "队列文件损坏、不可读或版本不兼容，已保留原文件并停止恢复以避免重复请求",
        { reason: this.quarantineReason },
      );
    }

    // 保留未知阶段记录而不派发，避免覆盖原文件。
    if (isRecord(parsed) && parsed.version === QUEUE_STATE_VERSION && Array.isArray(parsed.tasks)) {
      const unknown = parsed.tasks.filter(
        (item): item is Record<string, unknown> =>
          isRecord(item) && typeof item.stageId === "string" && !VALID_STAGE_IDS.has(item.stageId),
      );
      if (unknown.every((item) => isValidPersistedTask({ ...item, stageId: "tag" }))) {
        this.unknownTasks.push(...unknown);
        parsed = {
          ...parsed,
          tasks: parsed.tasks.filter((item) => !unknown.includes(item as Record<string, unknown>)),
        };
      }
    }

    if (!isValidPersistedState(parsed)) {
      const reason: QueueQuarantineReason =
        isRecord(parsed) && typeof parsed.version === "string" && parsed.version !== QUEUE_STATE_VERSION
          ? "unsupported-schema"
          : "invalid-schema";
      this.quarantineReason = reason;
      this.logger.warn("TaskQueue", "队列状态文件结构或版本不兼容，已隔离并保留原文件", {
        path: this.statePath,
        reason,
      });
      return err(
        "E310_INVALID_STATE",
        "队列文件损坏、不可读或版本不兼容，已保留原文件并停止恢复以避免重复请求",
        { reason },
      );
    }

    const ambiguity = findQueueAmbiguity(parsed.tasks);
    if (ambiguity) {
      this.quarantineReason = ambiguity;
      return err(
        "E310_INVALID_STATE",
        "队列文件存在冲突记录，已隔离并保留原文件",
        { reason: ambiguity },
      );
    }

    this.paused = parsed.paused;
    this.pausedStages.clear();
    for (const stageId of parsed.pausedStages ?? []) {
      this.pausedStages.add(stageId);
    }
    this.nextQueueOrder = Math.max(1, parsed.nextQueueOrder);
    let changed = false;
    const now = Date.now();
    const sorted = [...parsed.tasks].sort(
      (a, b) => a.queueOrder - b.queueOrder || a.createdAt - b.createdAt,
    );
    for (const item of sorted) {
      const task: TaskRecord = {
        id: item.id,
        workflowId: item.workflowId,
        nodeId: item.nodeId,
        stageId: item.stageId,
        queueOrder: item.queueOrder,
        state: item.state,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        attempt: item.attempt,
        ...(item.noteTitle !== undefined ? { noteTitle: item.noteTitle } : {}),
        ...(item.filePath !== undefined ? { filePath: item.filePath } : {}),
        ...(item.conceptType !== undefined ? { conceptType: item.conceptType } : {}),
        ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
        ...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
        ...(item.error !== undefined ? { error: { ...item.error } } : {}),
        ...(item.resultPendingCommit ? { resultPendingCommit: true } : {}),
      };
      // 启动恢复：运行中任务状态未知，绝不自动重发。
      if (task.state === "running") {
        task.state = "interrupted";
        task.finishedAt = now;
        task.updatedAt = now;
        task.error = {
          code: "E206_PROVIDER_REQUEST_UNCERTAIN",
          message: "插件在请求完成前退出，结果未知；不会自动重发，请确认后再重试",
          kind: "uncertain",
        };
        changed = true;
      }
      this.nextQueueOrder = Math.max(this.nextQueueOrder, task.queueOrder + 1);
      this.tasks.set(task.id, task);
    }

    if (changed) {
      const saved = await this.persist();
      if (!saved.ok) return saved;
    }
    this.notifyImmediate();
    this.schedule();
    return ok(undefined);
  }

  async enqueue(intent: EnqueueTaskInput): Promise<Result<string>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    if (this.quarantineReason) {
      return err("E310_INVALID_STATE", "队列文件处于隔离状态，停止接收新任务", {
        reason: this.quarantineReason,
      });
    }
    if (!intent.nodeId.trim()) return err("E101_INVALID_INPUT", "缺少节点标识 nodeId");
    // 校验阶段角色合法性（如阶段未知会抛出）。
    try {
      getStageRole(intent.stageId);
    } catch {
      return err("E101_INVALID_INPUT", `未知任务阶段: ${intent.stageId}`);
    }

    // 同一节点已有相同阶段活跃任务时拒绝重复入队。
    for (const existing of this.tasks.values()) {
      if (existing.state !== "pending" && existing.state !== "running") continue;
      if (
        (intent.workflowId && existing.workflowId === intent.workflowId && existing.stageId === intent.stageId) ||
        (existing.nodeId === intent.nodeId && existing.stageId === intent.stageId)
      ) {
        return err("E320_TASK_CONFLICT", "该笔记已有相同阶段的任务在队列中", {
          existingTaskId: existing.id,
          existingStageId: existing.stageId,
        });
      }
    }

    const now = Date.now();
    const id = `task-${generateUuid()}`;
    const workflowId = intent.workflowId?.trim() || `wf-${generateUuid()}`;
    const task: TaskRecord = {
      id,
      workflowId,
      nodeId: intent.nodeId,
      stageId: intent.stageId,
      queueOrder: this.nextQueueOrder++,
      state: "pending",
      createdAt: now,
      updatedAt: now,
      attempt: 1,
      ...(intent.noteTitle !== undefined ? { noteTitle: intent.noteTitle } : {}),
      ...(intent.filePath !== undefined ? { filePath: intent.filePath } : {}),
      ...(intent.conceptType !== undefined ? { conceptType: intent.conceptType } : {}),
      ...(intent.payload !== undefined ? { payload: { ...intent.payload } } : {}),
    };
    this.tasks.set(id, task);
    const saved = await this.persist();
    if (!saved.ok) {
      this.tasks.delete(id);
      return saved;
    }
    this.notifyImmediate();
    this.schedule();
    return ok(id);
  }

  async pause(): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    if (this.paused) return ok(undefined);
    this.paused = true;
    this.clearStageCooldownTimers();
    const saved = await this.persist();
    if (!saved.ok) {
      this.paused = false;
      return saved;
    }
    this.notifyImmediate();
    return ok(undefined);
  }

  async resume(options: ResumeOptions = {}): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    if (!this.paused && this.pausedStages.size === 0) return ok(undefined);
    const prevPaused = this.paused;
    const prevPausedStages = [...this.pausedStages];
    this.paused = false;
    this.pausedStages.clear();
    this.stageRateLimitCounts.clear();
    if (options.preserveCooldowns !== true) {
      this.clearStageCooldownTimers();
      this.stageCooldownUntil.clear();
    }
    const saved = await this.persist();
    if (!saved.ok) {
      this.paused = prevPaused;
      for (const stageId of prevPausedStages) this.pausedStages.add(stageId);
      return saved;
    }
    this.notifyImmediate();
    this.schedule();
    return ok(undefined);
  }

  async pauseStage(stageId: TaskStageId): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    if (this.pausedStages.has(stageId)) return ok(undefined);
    this.pausedStages.add(stageId);
    this.clearStageCooldown(stageId);
    const saved = await this.persist();
    if (!saved.ok) {
      this.pausedStages.delete(stageId);
      return saved;
    }
    this.notifyImmediate();
    return ok(undefined);
  }

  async resumeStage(stageId: TaskStageId): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    const wasPaused = this.pausedStages.delete(stageId);
    this.stageRateLimitCounts.delete(stageId);
    this.clearStageCooldown(stageId);
    if (wasPaused) {
      const saved = await this.persist();
      if (!saved.ok) {
        this.pausedStages.add(stageId);
        return saved;
      }
    }
    this.notifyImmediate();
    this.schedule();
    return ok(undefined);
  }

  cooldownStage(stageId: TaskStageId, untilMs: number): void {
    if (this.disposed) return;
    this.clearStageCooldown(stageId);
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      this.stageCooldownUntil.set(stageId, untilMs);
    }
    if (!this.paused && !this.pausedStages.has(stageId)) {
      this.schedule();
    }
  }

  async updateFileLocation(nodeId: string, filePath: string, noteTitle?: string): Promise<Result<number>> {
    if (this.disposed) return ok(0);
    let updated = 0;
    const now = Date.now();
    for (const task of this.tasks.values()) {
      if (task.nodeId !== nodeId) continue;
      if (task.state !== "pending" && task.state !== "failed" && task.state !== "interrupted") continue;
      const nextTitle = noteTitle?.trim();
      const pathChanged = task.filePath !== filePath;
      const titleChanged = Boolean(nextTitle && task.noteTitle !== nextTitle);
      if (!pathChanged && !titleChanged) continue;
      task.filePath = filePath;
      if (nextTitle) task.noteTitle = nextTitle;
      task.updatedAt = now;
      updated += 1;
    }
    if (updated === 0) return ok(0);
    const saved = await this.persist();
    if (!saved.ok) return saved;
    this.notifyImmediate();
    return ok(updated);
  }

  async cancel(taskId: string): Promise<Result<boolean>> {
    const task = this.tasks.get(taskId);
    if (!task) return err("E311_NOT_FOUND", "任务不存在");
    if (task.state !== "pending" && task.state !== "running") {
      return err("E310_INVALID_STATE", "只有等待中或运行中的任务可以取消");
    }
    const wasRunning = task.state === "running";
    const now = Date.now();
    task.state = "cancelled";
    task.finishedAt = now;
    task.updatedAt = now;
    this.clearTransientFields(task);
    this.runningPrimaryIds.delete(taskId);
    this.runningSideIds.delete(taskId);

    if (wasRunning) {
      const controller = this.controllers.get(taskId);
      controller?.abort();
      this.controllers.delete(taskId);
    }

    const saved = await this.persist();
    if (!saved.ok) return saved;
    try {
      await this.onTaskCancelled?.(cloneTaskForSnapshot(task));
    } catch (cause) {
      this.logger.warn("TaskQueue", "任务取消回调异常", { taskId, cause: String(cause) });
    }
    this.notifyImmediate();
    this.schedule();
    return ok(true);
  }

  async cancelAllActive(): Promise<Result<number>> {
    const activeIds = [...this.tasks.values()]
      .filter((task) => task.state === "pending" || task.state === "running")
      .map((task) => task.id);
    let count = 0;
    for (const id of activeIds) {
      const res = await this.cancel(id);
      if (res.ok && res.value) count += 1;
    }
    return ok(count);
  }

  async retry(taskId: string, options: RetryOptions = {}): Promise<Result<boolean>> {
    if (this.disposed) return err("E310_INVALID_STATE", "任务队列已停止");
    const task = this.tasks.get(taskId);
    if (!task) return err("E311_NOT_FOUND", "任务不存在");
    if (task.state !== "failed" && task.state !== "interrupted") {
      return err("E310_INVALID_STATE", "只有失败或中断的任务可以重试");
    }
    const uncertain = task.state === "interrupted" || task.error?.kind === "uncertain";
    if (uncertain && options.confirmUncertain !== true) {
      return err(
        "E310_INVALID_STATE",
        "该任务结果未知，需要用户明确确认（confirmUncertain: true）后才能重试",
        { taskId, code: task.error?.code },
      );
    }
    // 检查是否存在同阶段活跃冲突。
    for (const other of this.tasks.values()) {
      if (other.id === taskId) continue;
      if (other.state !== "pending" && other.state !== "running") continue;
      if (other.workflowId === task.workflowId && other.stageId === task.stageId) {
        return err("E320_TASK_CONFLICT", "同一工作流的该阶段已在运行中");
      }
    }
    const now = Date.now();
    task.state = "pending";
    task.attempt += 1;
    task.updatedAt = now;
    task.startedAt = undefined;
    task.finishedAt = undefined;
    task.error = undefined;
    task.progressText = undefined;
    task.queueOrder = this.nextQueueOrder++;

    const saved = await this.persist();
    if (!saved.ok) return saved;
    this.notifyImmediate();
    this.schedule();
    return ok(true);
  }

  /** 仅重试已知原因的 failed 任务；绝不自动重试 interrupted 或结果未知的任务。 */
  async retryAllFailed(): Promise<Result<number>> {
    const candidates = [...this.tasks.values()]
      .filter((task) => task.state === "failed" && task.error?.kind !== "uncertain")
      .map((task) => task.id);
    let retried = 0;
    for (const id of candidates) {
      const res = await this.retry(id);
      if (res.ok && res.value) retried += 1;
    }
    return ok(retried);
  }

  async remove(taskId: string): Promise<Result<boolean>> {
    const task = this.tasks.get(taskId);
    if (!task) return err("E311_NOT_FOUND", "任务不存在");
    if (task.state === "running") {
      return err("E310_INVALID_STATE", "运行中的任务请先取消后再移除");
    }
    this.tasks.delete(taskId);
    const saved = await this.persist();
    if (!saved.ok) {
      this.tasks.set(taskId, task);
      return saved;
    }
    this.notifyImmediate();
    return ok(true);
  }

  async clearTerminal(options: ClearTerminalOptions = {}): Promise<Result<number>> {
    const removable: TaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (task.state === "completed" || task.state === "cancelled") {
        removable.push(task);
      } else if (
        options.includeFailed &&
        task.state === "failed" &&
        task.error?.kind !== "uncertain"
      ) {
        removable.push(task);
      }
    }
    if (removable.length === 0) return ok(0);
    for (const task of removable) {
      this.tasks.delete(task.id);
    }
    const saved = await this.persist();
    if (!saved.ok) {
      for (const task of removable) this.tasks.set(task.id, task);
      return saved;
    }
    this.notifyImmediate();
    return ok(removable.length);
  }

  getTask(taskId: string): TaskRecord | undefined {
    const task = this.tasks.get(taskId);
    return task ? cloneTaskForSnapshot(task) : undefined;
  }

  getSnapshot(): QueueSnapshot {
    const tasks = [...this.tasks.values()]
      .sort((a, b) => a.queueOrder - b.queueOrder || a.createdAt - b.createdAt)
      .map(cloneTaskForSnapshot);
    return { paused: this.paused, pausedStages: this.getSortedPausedStages(), tasks };
  }

  private getSortedPausedStages(): TaskStageId[] {
    return TASK_STAGE_IDS.filter((id) => this.pausedStages.has(id));
  }

  subscribe(listener: (snapshot: QueueSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 等待所有当前运行中的任务收尾（主要用于测试与优雅卸载）。 */
  async drain(): Promise<void> {
    while (this.runningPromises.size > 0) {
      await Promise.allSettled([...this.runningPromises]);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubscribeSettings();
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
    this.clearAllRateLimitState();
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    await this.drain();
    await this.persistChain;
    this.listeners.clear();
  }

  private schedule(): void {
    if (this.disposed || this.paused) return;
    if (this.executors.size === 0) return;

    const pending = [...this.tasks.values()]
      .filter((task) => task.state === "pending")
      .sort((a, b) => a.queueOrder - b.queueOrder || a.createdAt - b.createdAt);

    if (pending.length === 0) return;

    const now = Date.now();
    const busyResources = new Set<string>();
    const runningStages = new Set<TaskStageId>();
    for (const id of this.runningPrimaryIds) {
      const running = this.tasks.get(id);
      if (running) {
        busyResources.add(normalizeResourceKey(running));
        runningStages.add(running.stageId);
      }
    }
    for (const id of this.runningSideIds) {
      const running = this.tasks.get(id);
      if (running) {
        busyResources.add(normalizeResourceKey(running));
        runningStages.add(running.stageId);
      }
    }

    if (this.concurrency > 1) {
      // 全局并发 > 1：所有就绪且不冲突同一笔记的任务共享并发池，避免队头阻塞。
      const totalRunning = this.runningPrimaryIds.size + this.runningSideIds.size;
      let available = this.concurrency - totalRunning;
      if (available <= 0) return;
      for (const task of pending) {
        if (available <= 0) break;
        if (this.pausedStages.has(task.stageId)) continue;
        if (this.deferIfCoolingDown(task.stageId, now)) continue;
        // 刚触发过限流的阶段在冷却结束后先单并发探活，避免瞬间并发撞墙；成功后恢复满并发。
        if ((this.stageRateLimitCounts.get(task.stageId) ?? 0) > 0 && runningStages.has(task.stageId)) continue;
        const resource = normalizeResourceKey(task);
        if (busyResources.has(resource)) continue;
        if (!this.resolveExecutor(task.stageId)) continue;
        busyResources.add(resource);
        runningStages.add(task.stageId);
        available -= 1;
        this.launchTask(task, isSideTask(task.stageId) ? "side" : "primary");
      }
      return;
    }

    // 全局并发 = 1：主写作通道串行 1 个任务；同时允许独立的后置侧任务
    // （tag/cards/verify/merge）在与主任务不冲突同一文件时并行执行。
    for (const task of pending) {
      if (this.pausedStages.has(task.stageId)) continue;
      if (this.deferIfCoolingDown(task.stageId, now)) continue;
      const resource = normalizeResourceKey(task);
      const side = isSideTask(task.stageId);
      if (!this.resolveExecutor(task.stageId)) continue;

      if (!side && this.runningPrimaryIds.size === 0 && !busyResources.has(resource)) {
        busyResources.add(resource);
        this.launchTask(task, "primary");
      } else if (side && this.runningSideIds.size === 0 && !busyResources.has(resource)) {
        busyResources.add(resource);
        this.launchTask(task, "side");
      }
    }
  }

  private deferIfCoolingDown(stageId: TaskStageId, now: number): boolean {
    const until = this.stageCooldownUntil.get(stageId);
    if (until === undefined) return false;
    const remaining = until - now;
    if (remaining <= 0) {
      this.clearStageCooldown(stageId);
      return false;
    }
    if (!this.stageCooldownTimers.has(stageId)) {
      // 限制单次定时器上限，避免超长冷却溢出 32 位有符号整数导致立即触发。
      const delay = Math.min(remaining, 2_147_483_647);
      const timer = setTimeout(() => {
        this.stageCooldownTimers.delete(stageId);
        if (Date.now() >= (this.stageCooldownUntil.get(stageId) ?? 0)) {
          this.stageCooldownUntil.delete(stageId);
        }
        if (!this.disposed && !this.paused && !this.pausedStages.has(stageId)) {
          this.schedule();
        }
      }, delay);
      this.stageCooldownTimers.set(stageId, timer);
    }
    return true;
  }

  private clearStageCooldown(stageId: TaskStageId): void {
    const timer = this.stageCooldownTimers.get(stageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.stageCooldownTimers.delete(stageId);
    }
    this.stageCooldownUntil.delete(stageId);
  }

  private clearStageCooldownTimers(): void {
    for (const timer of this.stageCooldownTimers.values()) {
      clearTimeout(timer);
    }
    this.stageCooldownTimers.clear();
  }

  private clearAllRateLimitState(): void {
    this.clearStageCooldownTimers();
    this.stageCooldownUntil.clear();
    this.stageRateLimitCounts.clear();
  }

  private resolveExecutor(stageId: TaskStageId): TaskExecutorFn | undefined {
    return this.executors.get(stageId) ?? this.executors.get("default");
  }

  private launchTask(task: TaskRecord, lane: "primary" | "side"): void {
    const executor = this.resolveExecutor(task.stageId);
    if (!executor) return;

    const now = Date.now();
    task.state = "running";
    task.startedAt = now;
    task.updatedAt = now;
    task.error = undefined;

    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    if (lane === "side") this.runningSideIds.add(task.id);
    else this.runningPrimaryIds.add(task.id);

    this.notifyImmediate();
    void this.persist();

    const runPromise = this.executeTask(task, executor, controller, lane);
    this.runningPromises.add(runPromise);
    void runPromise.finally(() => {
      this.runningPromises.delete(runPromise);
    });
  }

  private async executeTask(
    task: TaskRecord,
    executor: TaskExecutorFn,
    controller: AbortController,
    lane: "primary" | "side",
  ): Promise<void> {
    const configuredTimeout = this.settingsStore.getSettings().taskTimeoutMs;
    const timeoutMs =
      typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? Math.max(1000, configuredTimeout)
        : 600_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const context: TaskExecutionContext = {
      signal: controller.signal,
      updateProgress: (text: string) => {
        if (task.state !== "running" || controller.signal.aborted) return;
        task.progressText = text;
        this.notifyProgressThrottled();
      },
      acquireFileLock: (key: string) => this.fileMutex.acquire(key),
    };

    let result: Result<void>;
    try {
      result = await executor(task, context);
    } catch (cause) {
      result = err("E500_INTERNAL_ERROR", cause instanceof Error ? cause.message : String(cause));
    } finally {
      clearTimeout(timer);
      if (this.controllers.get(task.id) === controller) {
        this.controllers.delete(task.id);
      }
      if (lane === "side") this.runningSideIds.delete(task.id);
      else this.runningPrimaryIds.delete(task.id);
    }

    // 若运行期间已被取消或卸载，不覆盖取消状态。
    if (task.state !== "running") {
      this.schedule();
      return;
    }

    const now = Date.now();
    task.finishedAt = now;
    task.updatedAt = now;

    if (timedOut) {
      const timeoutError: TaskError = {
        code: "E205_TIMEOUT",
        message: "任务执行超时，请求结果未知；不会自动重发",
        kind: "uncertain",
        requestTimeoutMs: timeoutMs,
      };
      task.state = "interrupted";
      task.error = timeoutError;
      task.progressText = undefined;
      await this.persist();
      try {
        await this.onTaskFailed?.(cloneTaskForSnapshot(task), timeoutError);
      } catch (cause) {
        this.logger.warn("TaskQueue", "超时失败回调异常", { taskId: task.id, cause: String(cause) });
      }
      this.notifyImmediate();
      this.schedule();
      return;
    }

    if (result.ok) {
      this.stageRateLimitCounts.delete(task.stageId);
      this.clearStageCooldown(task.stageId);
      task.state = "completed";
      task.error = undefined;
      this.clearTransientFields(task);
      this.pruneHistory();
      await this.persist();
      this.notifyImmediate();
      this.schedule();
      return;
    }

    const failureKind = extractFailureKind(result.error);
    const taskError: TaskError = {
      code: result.error.code,
      message: result.error.message,
      kind: failureKind,
    };
    task.state = failureKind === "uncertain" ? "interrupted" : "failed";
    task.error = taskError;
    task.progressText = undefined;

    let rateLimitPausedCount = 0;
    if (!this.disposed && result.error.code === "E202_RATE_LIMITED") {
      const consecutive = (this.stageRateLimitCounts.get(task.stageId) ?? 0) + 1;
      this.stageRateLimitCounts.set(task.stageId, consecutive);
      const hasPendingSameStage = [...this.tasks.values()].some(
        (item) => item.state === "pending" && item.stageId === task.stageId,
      );
      if (
        consecutive >= RATE_LIMIT_PAUSE_THRESHOLD &&
        hasPendingSameStage &&
        !this.paused &&
        !this.pausedStages.has(task.stageId)
      ) {
        this.pausedStages.add(task.stageId);
        this.clearStageCooldown(task.stageId);
        rateLimitPausedCount = consecutive;
      } else if (!this.paused && !this.pausedStages.has(task.stageId)) {
        const retryAfterMs = extractRetryAfterMs(result.error);
        const cooldownMs = Math.min(
          RATE_LIMIT_MAX_COOLDOWN_MS,
          Math.max(retryAfterMs, RATE_LIMIT_BASE_COOLDOWN_MS * consecutive),
        );
        this.clearStageCooldown(task.stageId);
        this.stageCooldownUntil.set(task.stageId, now + cooldownMs);
      }
    }

    // 保留 payload 供手动重试使用。
    await this.persist();
    try {
      await this.onTaskFailed?.(cloneTaskForSnapshot(task), taskError);
    } catch (cause) {
      this.logger.warn("TaskQueue", "失败回调异常", { taskId: task.id, cause: String(cause) });
    }
    this.notifyImmediate();
    if (rateLimitPausedCount > 0) {
      try {
        await this.onRateLimitPause?.(task.stageId, rateLimitPausedCount);
      } catch (cause) {
        this.logger.warn("TaskQueue", "限流暂停回调异常", { stageId: task.stageId, cause: String(cause) });
      }
    }
    this.schedule();
  }

  private clearTransientFields(task: TaskRecord): void {
    delete task.payload;
    delete task.progressText;
  }

  private pruneHistory(): void {
    const completed = [...this.tasks.values()]
      .filter((task) => task.state === "completed" || task.state === "cancelled")
      .sort((a, b) => (a.finishedAt ?? a.updatedAt) - (b.finishedAt ?? b.updatedAt));
    const excess = completed.length - this.historyLimit;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i++) {
      this.tasks.delete(completed[i].id);
    }
  }

  private persist(): Promise<Result<void>> {
    if (this.quarantineReason) {
      return Promise.resolve(
        err("E310_INVALID_STATE", "队列文件处于隔离状态，已保留原文件并停止写入", {
          reason: this.quarantineReason,
        }),
      );
    }
    const pausedStages = this.getSortedPausedStages();
    const payload: Omit<PersistedQueueState, "tasks"> & {
      tasks: Array<PersistedTaskRecord | Record<string, unknown>>;
    } = {
      version: QUEUE_STATE_VERSION,
      paused: this.paused,
      ...(pausedStages.length > 0 ? { pausedStages } : {}),
      nextQueueOrder: this.nextQueueOrder,
      tasks: [
        ...[...this.tasks.values()]
          .sort((a, b) => a.queueOrder - b.queueOrder || a.createdAt - b.createdAt)
          .map(toPersistedTask),
        ...this.unknownTasks,
      ],
    };
    const serialized = JSON.stringify(payload, null, 2);
    const run = this.persistChain.then(() => atomicWriteText(this.statePath, serialized));
    this.persistChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private notifyImmediate(): void {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
    this.lastProgressNotifyAt = Date.now();
    this.emitSnapshot();
  }

  private notifyProgressThrottled(): void {
    const now = Date.now();
    const elapsed = now - this.lastProgressNotifyAt;
    if (elapsed >= this.progressThrottleMs) {
      this.notifyImmediate();
      return;
    }
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      this.lastProgressNotifyAt = Date.now();
      this.emitSnapshot();
    }, this.progressThrottleMs - elapsed);
  }

  private emitSnapshot(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (cause) {
        this.logger.warn("TaskQueue", "队列订阅回调异常", { cause: String(cause) });
      }
    }
  }
}
