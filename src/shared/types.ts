/**
 * Cognitive Razor v2 统一类型契约
 * 保持与 v1 data.json、Frontmatter、duplicate-pairs.json、queue-state.json 的 100% 持久化兼容。
 */

import type { TFile } from "obsidian";

// ============================================================================
// Result 与错误码
// ============================================================================

export type ErrorCode =
  | "E101_INVALID_INPUT"
  | "E102_CONFIG_ERROR"
  | "E201_PROVIDER_UNAVAILABLE"
  | "E202_RATE_LIMITED"
  | "E203_AUTH_FAILED"
  | "E204_PROVIDER_ERROR"
  | "E205_TIMEOUT"
  | "E206_PROVIDER_REQUEST_UNCERTAIN"
  | "E207_PROVIDER_ABORTED"
  | "E208_PROVIDER_STREAM_FAILED"
  | "E209_PROVIDER_ACCESS_DENIED"
  | "E210_MODEL_OUTPUT_INVALID"
  | "E301_FILE_NOT_FOUND"
  | "E302_FILE_ALREADY_EXISTS"
  | "E303_STORAGE_ERROR"
  | "E310_INVALID_STATE"
  | "E311_NOT_FOUND"
  | "E320_TASK_CONFLICT"
  | "E321_MERGE_CONTENT_CHANGED"
  | "E500_INTERNAL_ERROR";

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export type Ok<T> = { ok: true; value: T };
export type Err = { ok: false; error: ErrorInfo };
export type Result<T> = Ok<T> | Err;

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface ILogger {
  debug(module: string, message: string, context?: Record<string, unknown>): void;
  info(module: string, message: string, context?: Record<string, unknown>): void;
  warn(module: string, message: string, context?: Record<string, unknown>): void;
  error(module: string, message: string, error?: unknown, context?: Record<string, unknown>): void;
}

// ============================================================================
// 领域模型与 Frontmatter（与 v1 和 知识库总览.base 完全一致）
// ============================================================================

export const CR_TYPES = ["domain", "issue", "theory", "entity", "mechanism"] as const;
export type CRType = (typeof CR_TYPES)[number];

export type NoteState = "seed" | "draft" | "evergreen";

export interface CRFrontmatter {
  cruid: string;
  type: CRType;
  name: string;
  status: NoteState;
  created: string;
  updated: string;
  aliases: string[];
  tags: string[];
  parents: string[];
  sourceUids?: string[];
}

export interface ConceptName {
  chinese: string;
  english: string;
}

export interface DefineCandidate {
  name: ConceptName;
  confidence: number;
}

export interface DefinePreview {
  candidates: Record<CRType, DefineCandidate>;
  coreDefinition: string;
}

export type ConfirmedConceptSource = "define" | "hierarchical-expand" | "abstract-expand" | "redlink";

export interface ConfirmedConcept {
  type: CRType;
  name: ConceptName;
  coreDefinition: string;
  source: ConfirmedConceptSource;
  parents: string[];
  /** 红链创建等场景可指定目标路径，避免覆盖或改路径。 */
  targetPath?: string;
}

// ============================================================================
// 配置与模型参数（与 v1 data.json 100% 兼容）
// ============================================================================

export type ProviderApiFormat =
  | "openai-chat-completions"
  | "openai-responses"
  | "gemini-generative-language"
  | "anthropic-messages"
  | "disabled";

export type EmbeddingApiFormat = "openai-embeddings" | "disabled";

export const SERVICE_TIERS = ["standard", "flex", "priority"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

export interface ModelCapabilities {
  temperature: boolean;
  topP: boolean;
  reasoning: boolean;
  nativeWebSearch: boolean;
  promptCaching: boolean;
  promptCacheMode?: "implicit" | "explicit";
  promptCacheTtl?: "30m";
  responseContinuation: boolean;
}

export const DEFAULT_MODEL_CAPABILITIES: Readonly<ModelCapabilities> = Object.freeze({
  temperature: false,
  topP: false,
  reasoning: false,
  nativeWebSearch: false,
  promptCaching: false,
  responseContinuation: false,
  promptCacheMode: "implicit",
});

export interface ModelParameters {
  temperature?: number;
  topP?: number;
  reasoning_effort?: string;
  thinkingLevel?: string;
  thinkingBudget?: number;
  serviceTier?: ServiceTier;
  maxTokens?: number;
  embeddingDimension?: number;
}

/** 缺省表示继承；null 表示显式省略该参数；具体值表示覆盖。 */
export type ModelParameterOverrides = {
  [K in keyof ModelParameters]?: ModelParameters[K] | null;
};

export interface ProviderConfig {
  apiKey: string;
  baseUrl?: string;
  apiFormat: ProviderApiFormat;
  embeddingApiFormat: EmbeddingApiFormat;
  defaultChatModel: string;
  defaultEmbedModel: string;
  enabled: boolean;
  capabilities?: Partial<ModelCapabilities>;
  parameters?: ModelParameters;
  [extra: string]: unknown;
}

export type TaskType = "define" | "tag" | "write" | "index" | "verify" | "merge" | "cards";
export type QueueTaskType = Exclude<TaskType, "define" | "index">;

export interface TaskModelConfig {
  providerId: string;
  model: string;
  capabilities?: Partial<ModelCapabilities>;
  parameters?: ModelParameterOverrides;
}

export interface ResolvedTaskConfig {
  providerId: string;
  model: string;
  provider: ProviderConfig;
  capabilities: ModelCapabilities;
  temperature?: number;
  topP?: number;
  reasoningEffort?: string;
  thinkingLevel?: string;
  thinkingBudget?: number;
  serviceTier?: ServiceTier;
  maxTokens?: number;
  embeddingDimension?: number;
}

export interface DirectoryScheme {
  domain: string;
  issue: string;
  theory: string;
  entity: string;
  mechanism: string;
}

export interface PluginSettings {
  directoryScheme: DirectoryScheme;
  enableSemanticIndexing: boolean;
  enableDuplicateDetection: boolean;
  similarityThreshold: number;
  concurrency: number;
  taskTimeoutMs: number;
  logLevel: LogLevel;
  enableAutoVerify: boolean;
  verifyReportPresentation: "expanded" | "collapsed";
  queueDefaultFilter: "all" | "active" | "failed";
  queuePageSize: 25 | 50 | 100;
  providers: Record<string, ProviderConfig>;
  defaultProviderId: string;
  cardsSourceRoot: string;
  cardsTargetRoot: string;
  taskModels: Record<TaskType, TaskModelConfig>;
  providerTimeoutMs: number;
  providerMaxAttempts: number;
  enableStreamingKeepalive: boolean;
  streamingTransport: "node-http" | "renderer-fetch";
  [extra: string]: unknown;
}

export const DEFAULT_ENDPOINTS: Record<Exclude<ProviderApiFormat, "disabled">, string> = {
  "openai-chat-completions": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  "gemini-generative-language": "https://generativelanguage.googleapis.com/v1beta",
  "anthropic-messages": "https://api.anthropic.com/v1",
};

export const DEFAULT_DIRECTORY_SCHEME: DirectoryScheme = {
  domain: "C-知识库/1-领域",
  issue: "C-知识库/2-议题",
  theory: "C-知识库/3-理论",
  entity: "C-知识库/4-实体",
  mechanism: "C-知识库/5-机制",
};

export function createDefaultSettings(): PluginSettings {
  const emptyTask = (): TaskModelConfig => ({ providerId: "", model: "" });
  return {
    directoryScheme: { ...DEFAULT_DIRECTORY_SCHEME },
    enableSemanticIndexing: true,
    enableDuplicateDetection: true,
    similarityThreshold: 0.85,
    concurrency: 1,
    taskTimeoutMs: 600_000,
    logLevel: "info",
    enableAutoVerify: false,
    verifyReportPresentation: "expanded",
    queueDefaultFilter: "all",
    queuePageSize: 50,
    providers: {},
    defaultProviderId: "",
    cardsSourceRoot: "C-知识库",
    cardsTargetRoot: "D-习题库",
    taskModels: {
      define: emptyTask(),
      tag: emptyTask(),
      write: emptyTask(),
      index: emptyTask(),
      verify: emptyTask(),
      merge: emptyTask(),
      cards: emptyTask(),
    },
    providerTimeoutMs: 600_000,
    providerMaxAttempts: 3,
    enableStreamingKeepalive: true,
    streamingTransport: "node-http",
  };
}

// ============================================================================
// LLM 请求与响应
// ============================================================================

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatResponseFormat {
  type: "json_schema";
  json_schema: {
    name: string;
    description?: string;
    schema: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface UrlCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
}

export type WebSearchPurpose = "write" | "verify" | "cards";
export type ProviderAttemptReason = "initial" | "automatic-retry" | "manual-retry";

export interface ChatRequest {
  providerId: string;
  providerSnapshot?: ProviderConfig;
  model: string;
  requestLabel?: string;
  attemptReason?: ProviderAttemptReason;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoning_effort?: string;
  thinkingLevel?: string;
  thinkingBudget?: number;
  serviceTier?: ServiceTier;
  response_format?: ChatResponseFormat;
  webSearch?: { purpose: WebSearchPurpose };
  previousResponseId?: string;
  responsesInput?: Array<Record<string, unknown>>;
  promptCacheKey?: string;
  promptCacheMode?: "implicit" | "explicit";
  promptCacheTtl?: "30m";
  capabilities?: ModelCapabilities;
  signal?: AbortSignal;
  onProgress?: (deltaText: string) => void;
}

export interface ChatResponse {
  content: string;
  reportedModel?: string;
  reportedCacheMode?: "implicit" | "explicit";
  reportedCacheTtl?: "30m";
  reportedServiceTier?: string;
  responseId?: string;
  responsesOutput?: Array<Record<string, unknown>>;
  tokensUsed?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  finishReason?: string;
  citations?: UrlCitation[];
  webSearchUsed?: boolean;
}

export interface EmbedRequest {
  providerId: string;
  providerSnapshot?: ProviderConfig;
  model: string;
  input: string;
  dimensions?: number;
  attemptReason?: ProviderAttemptReason;
  signal?: AbortSignal;
}

export interface EmbedResponse {
  embedding: number[];
  tokensUsed?: number;
}

export interface ProviderProbeResult {
  chat: boolean;
  chatError?: { code: string; message: string };
  embedding: boolean;
  embeddingError?: { code: string; message: string };
  embeddingProbe?: {
    model: string;
    requestedDimensions?: number;
    actualDimensions?: number;
  };
}

// ============================================================================
// 任务与工作流
// ============================================================================

export const TASK_STAGE_IDS = [
  "tag",
  "core",
  "narrative",
  "structure",
  "process",
  "synthesis",
  "verify",
  "cards",
  "merge",
] as const;
export type TaskStageId = (typeof TASK_STAGE_IDS)[number];
export type WriteTaskStageId = Exclude<TaskStageId, "tag" | "verify" | "cards" | "merge">;

export type TaskState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type TaskFailureKind = "known" | "uncertain";

export interface TaskError {
  code: string;
  message: string;
  kind: TaskFailureKind;
  upstreamStatus?: number;
  requestTimeoutMs?: number;
  providerAttempts?: number;
}

export interface ConversationContinuation {
  previousResponseId?: string;
  providerId?: string;
  model?: string;
  apiFormat?: ProviderApiFormat;
  endpoint?: string;
  promptCacheKey?: string;
  promptCacheMode?: "implicit" | "explicit";
  systemPrompt?: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  responsesOutputHistory?: Array<Array<Record<string, unknown>>>;
}

export interface TaskRecord {
  id: string;
  workflowId: string;
  nodeId: string;
  stageId: TaskStageId;
  queueOrder: number;
  noteTitle?: string;
  filePath?: string;
  conceptType?: CRType;
  state: TaskState;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  attempt: number;
  error?: TaskError;
  /** 仅内存中使用的输入载荷，完成或取消后自动释放。 */
  payload?: Record<string, unknown>;
  /** 仅内存中使用的流式/阶段进度提示。 */
  progressText?: string;
  /** 阶段结果已落盘待本地提交，重载后无需重发模型请求。 */
  resultPendingCommit?: true;
}

export interface QueueSnapshot {
  paused: boolean;
  tasks: TaskRecord[];
}

// ============================================================================
// 向量、重复对与合并（vectors.bin v2 + v1 自动迁移）
// ============================================================================

export interface VectorEntry {
  uid: string;
  type: CRType;
  embedding: number[] | Float32Array;
  sourceHash?: string;
}

export interface VectorMetaEntry {
  uid: string;
  type: CRType;
  sourceHash?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VectorStoreMeta {
  version: "2.0.0";
  embeddingProfile: string;
  embeddingModel: string;
  dimensions: number;
  entries: VectorMetaEntry[];
}

export interface SearchResult {
  uid: string;
  similarity: number;
  name: string;
  path: string;
}

export interface VectorMaintenanceReport {
  indexedEntries: number;
  missingNotes: Array<{ uid: string; path: string; name: string; type: CRType }>;
  staleEntries: number;
  legacyFilesPendingMigration: number;
}

export interface DuplicatePair {
  id: string;
  nodeIdA: string;
  nodeIdB: string;
  type: CRType;
  similarity: number;
  status: "pending" | "dismissed";
}

export interface DuplicatePairsStore {
  version: "1.0.0";
  pairs: DuplicatePair[];
}

export interface DuplicateMergeNoteSnapshot {
  nodeId: string;
  path: string;
  content: string;
  contentHash: string;
  frontmatter: CRFrontmatter;
}

export interface DuplicateMergeDraft {
  pairId: string;
  canonicalNodeId: string;
  redundantNodeId: string;
  canonicalContentHash: string;
  redundantContentHash: string;
  body: string;
  name: string;
  aliases: string[];
  tags: string[];
  parents: string[];
  sourceUids: string[];
  conflicts: string[];
}

export interface LinkRepairEntry {
  path: string;
  expectedContent: string;
  replacementContent: string;
  replacements: number;
}

export interface LinkRepairPlan {
  entries: LinkRepairEntry[];
  replacementCount: number;
  skipped: string[];
}

export interface DuplicateMergeImpact {
  pairId: string;
  type: CRType;
  similarity: number;
  canonical: { nodeId: string; path: string; name: string };
  redundant: { nodeId: string; path: string; name: string };
  linkedPaths: string[];
  linkReplacements: number;
  ambiguousLinks: string[];
}

export interface DuplicateMergeInput {
  pairId: string;
  type: CRType;
  similarity: number;
  canonical: DuplicateMergeNoteSnapshot;
  redundant: DuplicateMergeNoteSnapshot;
  linkRepairPlan: LinkRepairPlan;
}

export interface DuplicateMergePreview extends DuplicateMergeInput {
  draft: DuplicateMergeDraft;
}

export type DuplicateMergePhase =
  | "prepared"
  | "canonical-written"
  | "links-repaired"
  | "redundant-trash-pending"
  | "redundant-trashed"
  | "completed"
  | "failed";

export interface DuplicateMergeOperation {
  id: string;
  version: "1.0.0";
  phase: DuplicateMergePhase;
  preview: DuplicateMergePreview;
  canonicalTargetContent: string;
  completedPaths: string[];
  error?: { code: string; message: string };
  updatedAt: number;
}

export interface DuplicateMergeOperationsStore {
  version: "1.0.0";
  operations: DuplicateMergeOperation[];
}

// ============================================================================
// 核查问题、局部修改补丁与红链
// ============================================================================

export interface VerifyIssue {
  index: number;
  line: number;
  title: string;
  checked: boolean;
  quote?: string;
  headingHint?: string;
  targetLine?: number;
  rawBlock: string;
}

export interface VerifyFixPatch {
  issueIndex?: number;
  original: string;
  replacement: string;
  reason: string;
}

export interface PatchPreviewItem {
  patch: VerifyFixPatch;
  applicable: boolean;
  skipReason?: string;
  startOffset?: number;
  endOffset?: number;
  selected: boolean;
}

export interface RedlinkCandidate {
  id: string;
  targetPath: string;
  displayName: string;
  inferredType: CRType;
  typeLocked: boolean;
  referenceCount: number;
  sources: string[];
  /** 同类型下因同英文名异译名合并进来的其他断链目标路径，便于创建/重连时一并修链。 */
  variantTargets?: string[];
}

export interface ExpandCandidate {
  name: ConceptName;
  type: CRType;
  coreDefinition: string;
  source: "hierarchical-expand" | "abstract-expand";
  parents: string[];
  exists: boolean;
  /** 已有笔记尚未挂到当前笔记下，或正文链接写法与已有笔记不同时，确认后更新而不新建。 */
  update?: ExpandNoteUpdate;
}

export interface ExpandNoteUpdate {
  path: string;
  name: string;
  sourcePath: string;
  /** 当前笔记正文里指向不存在文件的链接目标，需要改为指向已有笔记。 */
  brokenTarget?: string;
  /** 更新后的完整上级列表；缺省表示上级无须改动。 */
  parents?: string[];
}

// ============================================================================
// 跨模块服务接口（供 W1-W5 解耦对接）
// ============================================================================

export interface ILlmClient {
  chat(request: ChatRequest): Promise<Result<ChatResponse>>;
  embed(request: EmbedRequest): Promise<Result<EmbedResponse>>;
  probe(provider: ProviderConfig, modelOverride?: string): Promise<ProviderProbeResult>;
  resolveTaskConfig(settings: PluginSettings, taskType: TaskType): Result<ResolvedTaskConfig>;
  dispose(): void;
}

export interface ISettingsStore {
  getSettings(): PluginSettings;
  loadSettings(): Promise<Result<PluginSettings>>;
  updateSettings(patch: Partial<PluginSettings>): Promise<Result<PluginSettings>>;
  replaceSettings(next: PluginSettings): Promise<Result<PluginSettings>>;
  subscribe(listener: (settings: PluginSettings) => void): () => void;
  exportPublicSettings(): Record<string, unknown>;
}

export interface INotesStore {
  start(): void;
  dispose(): void;
  getFileByCruid(cruid: string): TFile | undefined;
  getCruidByPath(path: string): string | undefined;
  listKnowledgeFiles(type?: CRType): Array<{ cruid: string; file: TFile; frontmatter: CRFrontmatter }>;
  readFrontmatter(file: TFile): Promise<Result<CRFrontmatter>>;
  readNote(file: TFile): Promise<Result<{ frontmatter: CRFrontmatter; body: string; raw: string }>>;
  createSeedNote(concept: ConfirmedConcept, scheme: DirectoryScheme): Promise<Result<{ file: TFile; frontmatter: CRFrontmatter }>>;
  updateFrontmatter(file: TFile, updater: (fm: Record<string, unknown>) => void): Promise<Result<void>>;
  replaceIfUnchanged(path: string, expectedRaw: string, nextRaw: string): Promise<"updated" | "conflict" | "missing">;
  writeVerifiedReport(file: TFile, reportBlock: string): Promise<Result<void>>;
  markEvergreen(file: TFile): Promise<Result<void>>;
  trashFile(file: TFile): Promise<Result<void>>;
  subscribeChange(listener: () => void): () => void;
}

export interface IVectorStore {
  load(): Promise<Result<void>>;
  upsert(entry: VectorEntry): Promise<Result<void>>;
  delete(uid: string): Promise<Result<void>>;
  search(type: CRType, embedding: number[] | Float32Array, threshold: number, excludeUid?: string): Promise<Result<Array<{ uid: string; similarity: number }>>>;
  findAllPairs?(threshold: number): Promise<Result<Array<{ nodeIdA: string; nodeIdB: string; type: CRType; similarity: number }>>>;
  getMeta(): VectorStoreMeta | null;
  getEntryCount(): number;
  getSourceHash(uid: string): string | undefined;
  reconfigure(profile: string, model: string, dimensions?: number): Promise<Result<void>>;
  reset(): Promise<Result<void>>;
  dispose(): void;
}

export interface IDuplicateStore {
  load(): Promise<Result<void>>;
  getPendingPairs(): DuplicatePair[];
  getPair(pairId: string): DuplicatePair | undefined;
  refreshForNode(uid: string, type: CRType, matches: Array<{ uid: string; similarity: number }>): Promise<Result<void>>;
  replaceAllPairs?(matches: Array<{ nodeIdA: string; nodeIdB: string; type: CRType; similarity: number }>): Promise<Result<void>>;
  dismissPair(pairId: string): Promise<Result<void>>;
  removePairsByNodeId(nodeId: string): Promise<Result<number>>;
  subscribe(listener: () => void): () => void;
}
