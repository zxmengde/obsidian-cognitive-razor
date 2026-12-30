/**
 * Define, Create, Expand, and Semantic Indexing workflows.
 *
 * Cross-module dependencies (W1 LLM, W2 Storage, W3 Content) are injected
 * through small ports defined here using `../shared/types` contracts so
 * `src/runtime.ts` can wire all workers cleanly without circular imports.
 */

import { TFile, normalizePath } from "obsidian";
import type { App } from "obsidian";
import { FIELD_HEADINGS, getWriteStages } from "../shared/stages";
import type { StageDefinition } from "../shared/stages";
import { CR_TYPES } from "../shared/types";
import type {
  CRFrontmatter,
  CRType,
  ChatMessage,
  ChatResponseFormat,
  ConceptName,
  ConfirmedConcept,
  ConversationContinuation,
  DefineCandidate,
  DefinePreview,
  DirectoryScheme,
  ExpandCandidate,
  ExpandNoteUpdate,
  IDuplicateStore,
  ILlmClient,
  ILogger,
  INotesStore,
  ISettingsStore,
  IVectorStore,
  PatchPreviewItem,
  Result,
  TaskRecord,
  VerifyIssue,
  WriteTaskStageId,
} from "../shared/types";
import {
  conceptNameKey,
  err,
  extractLinkTarget,
  formatCRTimestamp,
  formatConceptName,
  generateUuid,
  isResidualDomainBucket,
  normalizeAliases,
  normalizeTags,
  ok,
  parseConceptName,
  sanitizeFileName,
  sanitizeStructuredValue,
  sha256Hex,
  stripVerifyReport,
} from "../shared/utils";
import { markdownCodeMask } from "../content/renderer";
import type { ExistingNoteResolver } from "../content/renderer";
import { createAncestorLookup, dropAncestorParents } from "../storage/duplicates";
import { repointLink, rewriteFrontmatterParents } from "./merge";
import type { TaskExecutionContext, TaskQueue } from "./queue";

// ============================================================================
// 解耦端口接口（供 src/runtime.ts 注入 W1/W2/W3 实现）
// ============================================================================

export interface VaultContextSnapshot {
  parentSummaries: Array<{ name: string; definition?: string; boundary?: string }>;
  siblingNames: string[];
}

export interface WriteStagePromptContext {
  concept: ConfirmedConcept;
  directoryScheme: DirectoryScheme;
  vaultContext?: VaultContextSnapshot;
  existingBody?: string;
}

export interface MergePromptContext {
  type: CRType;
  sectionOrder: string[];
  canonical: { nodeId: string; path: string; frontmatter: CRFrontmatter; content: string };
  redundant: { nodeId: string; path: string; frontmatter: CRFrontmatter; content: string };
}

export interface PromptBuilderPort {
  buildDefine(rawInput: string): Result<string>;
  buildTag(context: { name: string; type: CRType; coreDefinition: string; body?: string }): Result<string>;
  buildWriteStage(stage: StageDefinition, context: WriteStagePromptContext): Result<string>;
  buildVerify(context: { title: string; type: CRType; body: string }): Result<string>;
  buildVerifyFix(context: { body: string; issues: VerifyIssue[] }): Result<string>;
  buildRevise(context: { body: string; instruction: string }): Result<string>;
  buildCards(context: { title: string; type: CRType; body: string }): Result<string>;
  buildMerge(context: MergePromptContext): Result<string>;
  buildAbstractExpand?(context: {
    title: string;
    type: CRType;
    body: string;
    neighbors: Array<{ name: string; path: string; similarity: number }>;
  }): Result<string>;
}

export interface SchemaValidatorPort {
  getSchema(schemaKey: string): ChatResponseFormat | undefined;
  validate<T = Record<string, unknown>>(schemaKey: string, rawJson: string): Result<T>;
}

export interface RendererPort {
  renderStageFields(
    type: CRType,
    stageId: WriteTaskStageId,
    data: Record<string, unknown>,
    options?: { directoryScheme?: DirectoryScheme; resolveExisting?: ExistingNoteResolver },
  ): string;
  mergeStageBody(
    existingBody: string,
    type: CRType,
    stageId: WriteTaskStageId,
    renderedSection: string,
  ): string;
  stripForEmbedding(rawContent: string, frontmatter?: CRFrontmatter): string;
  renderMarkdown?(frontmatter: CRFrontmatter, body: string, existingRaw?: string): string;
}

export interface PatchPort {
  anchorPatches(rawContent: string, rawPatches: Array<{ issueIndex?: number; original: string; replacement: string; reason: string }>, issues?: VerifyIssue[]): PatchPreviewItem[];
  applyPatches(
    rawContent: string,
    expectedSnapshot: string,
    patches: PatchPreviewItem[],
    issues?: VerifyIssue[],
  ): Result<{ nextContent: string; appliedCount: number; resolvedIssueLines: number[] }>;
}

export interface CreateExpandDeps {
  app: App;
  settingsStore: ISettingsStore;
  notesStore: INotesStore;
  vectorStore: IVectorStore;
  duplicateStore: IDuplicateStore;
  llm: ILlmClient;
  queue: TaskQueue;
  promptBuilder: PromptBuilderPort;
  schemaValidator: SchemaValidatorPort;
  renderer: RendererPort;
  logger: ILogger;
  /** 可选：启用自动核查时在写作完成后触发核查任务入队。 */
  onAutoVerify?: (file: TFile) => Promise<Result<string>>;
  getEmbeddingProfile?: () => string;
}

export interface CreateConfirmResult {
  file: TFile;
  cruid: string;
  workflowId: string;
  writeTaskId: string;
}

export interface ExpandConfirmItemResult {
  candidate: ExpandCandidate;
  /** 已有笔记只更新上级或链接，不产生创建任务，成功时值为 undefined。 */
  result: Result<CreateConfirmResult | undefined>;
}

export interface ReindexSingleResult {
  indexed: boolean;
  reused: boolean;
  skipped: boolean;
  uid?: string;
}

export interface ReindexBatchResult {
  indexed: number;
  reused: number;
  skipped: number;
  failed: Array<{ path: string; code: string; message: string }>;
}

const FRONTMATTER_REGEX = /^---(?:\r\n|\n|\r)[\s\S]*?(?:\r\n|\n|\r)[ \t]*---[ \t]*(?:(?:\r\n|\n|\r)|$)/;

const HIERARCHICAL_SECTION_TARGETS: Readonly<Record<CRType, ReadonlyArray<{ field: string; targetType: CRType; aliases?: readonly string[] }>>> = {
  domain: [
    { field: "sub_domains", targetType: "domain", aliases: ["子领域", "下属领域"] },
    { field: "issues", targetType: "issue", aliases: ["核心议题"] },
  ],
  issue: [
    { field: "sub_issues", targetType: "issue", aliases: ["子议题", "下属议题"] },
    { field: "theories", targetType: "theory", aliases: ["相关理论"] },
  ],
  theory: [
    { field: "sub_theories", targetType: "theory", aliases: ["子理论", "下属理论"] },
    { field: "entities", targetType: "entity", aliases: ["核心实体"] },
    { field: "mechanisms", targetType: "mechanism", aliases: ["核心机制", "关键机制"] },
  ],
  entity: [],
  mechanism: [],
};

/** 跨中文译名仅凭英文名判定同名时的最小规范长度，避免短缩写（如 AI/QED）误撞。 */
const MIN_ENGLISH_ONLY_KEY_LENGTH = 4;

const MAX_PARENT_SUMMARIES = 2;
const MAX_PARENT_SUMMARY_CHARS = 550;
const MAX_SIBLING_NAMES = 60;

function extractRawFrontmatterBlock(raw: string): string {
  return FRONTMATTER_REGEX.exec(raw)?.[0] ?? "";
}

function defaultStripForEmbedding(raw: string): string {
  const withoutFm = raw.replace(FRONTMATTER_REGEX, "");
  return stripVerifyReport(withoutFm).trim();
}

/** 各写作阶段视为完成所需的二级标题：all 须全部非空，any 至少一个非空。 */
const WRITE_STAGE_COMPLETION: Readonly<Record<string, { all?: readonly string[]; any?: readonly string[] }>> = {
  "domain:core": { all: ["定义", "核心问题", "方法论"] },
  "domain:narrative": { all: ["历史脉络", "整体理解"] },
  "domain:structure": { any: ["子领域", "核心议题"] },
  "issue:core": { all: ["定义", "核心张力", "重要性", "认识障碍", "反直觉点"] },
  "issue:narrative": { all: ["历史脉络", "整体理解"] },
  "issue:structure": { any: ["子议题", "各方视角", "相关理论"] },
  "theory:core": { all: ["定义", "逻辑结构"], any: ["前提", "核心预言", "局限性"] },
  "theory:narrative": { all: ["历史脉络", "整体理解"] },
  "theory:structure": { any: ["子理论", "核心实体", "核心机制"] },
  "entity:core": { all: ["定义", "分类体系", "核心属性"] },
  "entity:synthesis": { all: ["整体理解"], any: ["组成结构", "典型例子", "反例与边界"] },
  "mechanism:core": { all: ["定义", "触发条件", "作用对象"] },
  "mechanism:process": { all: ["因果链条"] },
  "mechanism:synthesis": { all: ["整体理解"] },
};

/** 判断正文中某写作阶段是否已落盘，用于中断后续写时不重复消耗配额。 */
export function hasCompletedWriteStage(body: string, type: CRType, stageId: WriteTaskStageId): boolean {
  const rule = WRITE_STAGE_COMPLETION[`${type}:${stageId}`];
  if (!rule) return false;

  const filled = new Set<string>();
  let heading: string | undefined;
  let fence: string | undefined;
  for (const line of stripVerifyReport(body).split(/\r?\n/)) {
    const markerMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    const marker = markerMatch?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.slice(markerMatch![0].length).trim()) {
        fence = undefined;
      }
    } else if (marker) {
      fence = marker;
    } else {
      if (/^#[ \t]+/.test(line)) {
        heading = undefined;
        continue;
      }
      const match = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
      if (match) {
        heading = match[1];
        continue;
      }
    }
    if (heading && line.trim()) filled.add(heading);
  }

  return (rule.all ?? []).every((h) => filled.has(h)) && (!rule.any || rule.any.some((h) => filled.has(h)));
}

function extractSectionText(body: string, headings: string[]): string | undefined {
  const lines = body.split(/\r?\n/);
  const wanted = new Set(headings.map((h) => h.trim().toLowerCase()));
  let capturing = false;
  let capturedLevel = 0;
  const out: string[] = [];
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) {
      const level = match[1].length;
      if (capturing && level <= capturedLevel) break;
      if (!capturing && wanted.has(match[2].trim().toLowerCase())) {
        capturing = true;
        capturedLevel = level;
        continue;
      }
    }
    if (capturing) out.push(line);
  }
  const text = out.join("\n").trim();
  return text || undefined;
}

function parseBulletLinkLine(line: string): { target: string; description?: string } | null {
  const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
  if (!bullet) return null;
  const content = bullet[1].trim();
  const wikiMatch = /^(\[\[[^\]]+\]\])(.*)$/.exec(content);
  if (wikiMatch) {
    const target = extractLinkTarget(wikiMatch[1]);
    const rest = wikiMatch[2].replace(/^\s*(?:\([^)]*\))?\s*[：:]?\s*/, "").trim();
    return target ? { target, description: rest || undefined } : null;
  }
  const mdMatch = /^(\[[^\]]*\]\([^)]+\))(.*)$/.exec(content);
  if (mdMatch) {
    const target = extractLinkTarget(mdMatch[1]);
    const rest = mdMatch[2].replace(/^\s*(?:\([^)]*\))?\s*[：:]?\s*/, "").trim();
    return target ? { target, description: rest || undefined } : null;
  }
  return null;
}

function isValidDefinePreview(value: unknown): value is DefinePreview {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.coreDefinition !== "string") return false;
  if (!record.candidates || typeof record.candidates !== "object") return false;
  const candidates = record.candidates as Record<string, unknown>;
  return CR_TYPES.every((type) => {
    const c = candidates[type] as DefineCandidate | undefined;
    return (
      !!c &&
      typeof c === "object" &&
      !!c.name &&
      typeof c.name.chinese === "string" &&
      typeof c.name.english === "string" &&
      typeof c.confidence === "number"
    );
  });
}

export class CreateExpandWorkflow {
  private readonly deps: CreateExpandDeps;
  private indexChain: Promise<void> = Promise.resolve();
  private autoVerifyHandler?: (file: TFile) => Promise<Result<string>>;

  constructor(deps: CreateExpandDeps) {
    this.deps = deps;
    this.autoVerifyHandler = deps.onAutoVerify;
    this.registerExecutors();
  }

  /** 允许 runtime 在 VerifyCardsWorkflow 创建后回填自动核查回调，避免循环依赖。 */
  setAutoVerifyHandler(handler: (file: TFile) => Promise<Result<string>>): void {
    this.autoVerifyHandler = handler;
  }

  private registerExecutors(): void {
    const writeStages: WriteTaskStageId[] = ["core", "narrative", "structure", "process", "synthesis"];
    for (const stageId of writeStages) {
      this.deps.queue.registerExecutor(stageId, (task, ctx) => this.executeWriteWorkflow(task, ctx));
    }
    this.deps.queue.registerExecutor("tag", (task, ctx) => this.executeTagTask(task, ctx));
  }

  /** Define 独立于 TaskQueue，支持立即 AbortSignal 取消。 */
  async defineConcept(rawInput: string, signal?: AbortSignal): Promise<Result<DefinePreview>> {
    const trimmed = rawInput.trim();
    if (!trimmed) return err("E101_INVALID_INPUT", "请输入需要识别的概念");
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "概念识别已取消");

    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "define");
    if (!resolved.ok) return resolved;

    const prompt = this.deps.promptBuilder.buildDefine(trimmed);
    if (!prompt.ok) return prompt;

    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: "define",
      attemptReason: "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      response_format: this.deps.schemaValidator.getSchema("define"),
      capabilities: resolved.value.capabilities,
      signal,
    });
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "概念识别已取消");
    if (!response.ok) return response;

    const validated = this.deps.schemaValidator.validate<DefinePreview>("define", response.value.content);
    if (!validated.ok) return validated;
    const sanitized = sanitizeStructuredValue(validated.value);
    if (!isValidDefinePreview(sanitized)) {
      return err("E210_MODEL_OUTPUT_INVALID", "概念识别结果缺少必要字段");
    }
    return ok(sanitized);
  }

  /**
   * 确认创建概念：
   * 1) 创建前校验 tag 与 write 模型可用，且同类型下没有同名笔记；
   * 2) 固定 directoryScheme 与 enableAutoVerify 快照；
   * 3) 创建 seed 笔记（拒绝覆盖）；
   * 4) 入队写作阶段任务（完成后并行执行 tag + reindex，并按快照决定是否入队 verify）。
   */
  async confirmCreate(
    concept: ConfirmedConcept,
    options: { signal?: AbortSignal } = {},
  ): Promise<Result<CreateConfirmResult>> {
    if (options.signal?.aborted) return err("E207_PROVIDER_ABORTED", "创建已取消");
    const settings = this.deps.settingsStore.getSettings();
    const tagModel = this.deps.llm.resolveTaskConfig(settings, "tag");
    if (!tagModel.ok) {
      return err("E102_CONFIG_ERROR", `标签任务模型不可用: ${tagModel.error.message}`, tagModel.error.details);
    }
    const writeModel = this.deps.llm.resolveTaskConfig(settings, "write");
    if (!writeModel.ok) {
      return err("E102_CONFIG_ERROR", `撰写任务模型不可用: ${writeModel.error.message}`, writeModel.error.details);
    }

    const directorySchemeSnapshot: DirectoryScheme = { ...settings.directoryScheme };
    const autoVerifySnapshot = settings.enableAutoVerify === true;
    const stages = getWriteStages(concept.type);
    if (stages.length === 0) {
      return err("E101_INVALID_INPUT", `类型 ${concept.type} 没有可用写作阶段`);
    }

    const sameName = this.findSameNameNote(concept.type, concept.name);
    if (sameName) {
      return err(
        "E302_FILE_ALREADY_EXISTS",
        `已有同名笔记「${sameName.name}」，没有重复创建。如果确实是另一个概念，请调整名称以示区分。`,
      );
    }

    const created = await this.deps.notesStore.createSeedNote(concept, directorySchemeSnapshot);
    if (!created.ok) return created;

    const { file, frontmatter } = created.value;
    await this.repairMatchingUnresolvedLinks(file, frontmatter.name);
    const workflowId = `create-${generateUuid()}`;
    const enqueued = await this.deps.queue.enqueue({
      workflowId,
      nodeId: frontmatter.cruid,
      stageId: stages[0].id as WriteTaskStageId,
      noteTitle: frontmatter.name,
      filePath: file.path,
      conceptType: concept.type,
      payload: {
        concept,
        directoryScheme: directorySchemeSnapshot,
        enableAutoVerify: autoVerifySnapshot,
      },
    });
    if (!enqueued.ok) return enqueued;

    return ok({
      file,
      cruid: frontmatter.cruid,
      workflowId,
      writeTaskId: enqueued.value,
    });
  }

  /**
   * 新建种子笔记后，把知识笔记中仅标点/横线/空白写法不同的未解析双链指向它。
   * 尽力而为：任何失败只记日志，不影响创建。
   */
  private async repairMatchingUnresolvedLinks(createdFile: TFile, canonicalName: string): Promise<void> {
    try {
      const unresolved = this.deps.app.metadataCache?.unresolvedLinks;
      if (!unresolved) return;
      const target = parseConceptName(canonicalName);
      const targetZh = conceptNameKey(target.chinese);
      const targetEn = conceptNameKey(target.english);
      // 只修双语名称都对得上的链接，单语匹配误改风险高。
      if (!targetZh || !targetEn) return;
      const createdPath = createdFile.path.replace(/\.md$/i, "");
      // 含这些字符时无法写成双链。
      if (/[[\]#^|]/.test(`${createdPath}${canonicalName}`)) return;
      const slash = createdPath.lastIndexOf("/");
      const createdDir = slash < 0 ? "" : createdPath.slice(0, slash);
      const createdBase = createdPath.slice(slash + 1).toLowerCase();

      const matches = (rawTarget: string): boolean => {
        const normalized = rawTarget.trim().replace(/\.md$/i, "");
        // 与新文件名一致的链接 Obsidian 本身即可解析。
        if (normalized === createdPath || normalized.toLowerCase() === createdBase) return false;
        const cut = normalized.lastIndexOf("/");
        if (cut >= 0 && normalized.slice(0, cut) !== createdDir) return false;
        const candidate = parseConceptName(normalized.slice(cut + 1));
        return conceptNameKey(candidate.chinese) === targetZh && conceptNameKey(candidate.english) === targetEn;
      };

      for (const sourcePath of Object.keys(unresolved)) {
        // 只改插件索引内的知识笔记，绝不触碰用户的其他笔记。
        if (sourcePath === createdFile.path || !this.deps.notesStore.getCruidByPath(sourcePath)) continue;
        const targets = new Set(
          Object.keys(unresolved[sourcePath] ?? {})
            .filter(matches)
            .map((k) => k.trim().replace(/\.md$/i, "")),
        );
        if (targets.size === 0) continue;
        const source = this.getTFileByPath(sourcePath);
        if (!source) continue;

        const release = await this.deps.queue.acquireFileLock(source.path);
        try {
          const read = await this.deps.notesStore.readNote(source);
          if (!read.ok) continue;
          const original = read.value.raw;
          const header = extractRawFrontmatterBlock(original);
          const body = original.slice(header.length);

          // frontmatter parents 走 YAML 感知改写，保持 `[[basename]]` 形态且避免破坏引号或跨节遮蔽。
          const nextHeader = header
            ? rewriteFrontmatterParents(header, (val) => {
                const m = /^\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]$/.exec(val.trim());
                if (!m) return { value: val, changed: false };
                const hashIdx = m[1].indexOf("#");
                const rawPath = hashIdx < 0 ? m[1] : m[1].slice(0, hashIdx);
                const normPath = rawPath.trim().replace(/\.md$/i, "");
                if (!targets.has(normPath)) return { value: val, changed: false };
                return { value: `[[${createdFile.basename}]]`, changed: true };
              }).header
            : header;

          const mask = markdownCodeMask(body);
          const nextBody = body.replace(
            /(?<![!\\])\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g,
            (full, linkTarget: string, label: string | undefined, offset: number) => {
              if (mask[offset]) return full;
              const hashIdx = linkTarget.indexOf("#");
              const rawPath = hashIdx < 0 ? linkTarget : linkTarget.slice(0, hashIdx);
              const subpath = hashIdx < 0 ? "" : linkTarget.slice(hashIdx);
              const normPath = rawPath.trim().replace(/\.md$/i, "");
              if (!targets.has(normPath)) return full;
              const oldBase = normPath.split("/").pop() ?? "";
              if (label === undefined && subpath) {
                return `[[${createdPath}${subpath}]]`;
              }
              const followsName =
                label === undefined || label.trim() === oldBase || conceptNameKey(label) === conceptNameKey(oldBase);
              return `[[${createdPath}${subpath}|${followsName ? canonicalName : label}]]`;
            },
          );
          const next = `${nextHeader}${nextBody}`;
          if (next === original) continue;
          const status = await this.deps.notesStore.replaceIfUnchanged(source.path, original, next);
          if (status !== "updated") {
            this.deps.logger.warn("CreateExpandWorkflow", "修复未解析链接时笔记已变化，跳过", {
              filePath: source.path,
              status,
            });
          }
        } finally {
          release();
        }
      }
    } catch (error) {
      this.deps.logger.warn("CreateExpandWorkflow", "修复未解析链接失败", {
        filePath: createdFile.path,
        error: String(error),
      });
    }
  }

  /**
   * 顺序执行某一类型的全部写作阶段（core -> narrative/process -> structure/synthesis），
   * 完成后置 status="draft"，并并行触发 tag + semantic reindex（以及可选 auto-verify）。
   */
  private async executeWriteWorkflow(
    task: TaskRecord,
    context: TaskExecutionContext,
  ): Promise<Result<void>> {
    if (!task.filePath) return err("E310_INVALID_STATE", "写作任务缺少文件路径，请重新创建");
    const settings = this.deps.settingsStore.getSettings();
    const payload = task.payload as {
      concept?: ConfirmedConcept;
      directoryScheme?: DirectoryScheme;
      enableAutoVerify?: boolean;
    } | undefined;
    let concept = payload?.concept;
    if (!concept) {
      // 队列文件不保存 payload，重启后从种子笔记还原概念，否则等待和重试的任务都会失败。
      const restored = await this.restoreConcept(task, task.filePath);
      if (!restored.ok) return restored;
      concept = restored.value;
    }
    const enableAutoVerify = payload?.enableAutoVerify ?? settings.enableAutoVerify === true;

    const resolved = this.deps.llm.resolveTaskConfig(settings, "write");
    if (!resolved.ok) return resolved;

    const directoryScheme = payload?.directoryScheme ?? { ...settings.directoryScheme };
    const stages = getWriteStages(concept.type);
    const file = this.deps.notesStore.getFileByCruid(task.nodeId)
      ?? this.getTFileByPath(task.filePath);
    if (!file) return err("E301_FILE_NOT_FOUND", `找不到目标笔记: ${task.filePath}`);

    let currentBody = "";
    let startIndex = 0;
    const existing = await this.deps.notesStore.readNote(file);
    if (existing.ok) {
      currentBody = existing.value.body;
      // 仅种子笔记续写：draft 之后的内容可能经过用户修改，重跑应按原流程整段生成。
      if (existing.value.frontmatter.status === "seed" && currentBody.trim().length > 0) {
        while (startIndex < stages.length && hasCompletedWriteStage(currentBody, concept.type, stages[startIndex].id as WriteTaskStageId)) {
          startIndex += 1;
        }
      }
    }
    if (startIndex > 0) {
      this.deps.logger.info("CreateExpandWorkflow", "从已完成阶段断点续写", {
        filePath: file.path,
        startStage: stages[startIndex]?.id ?? "finalize",
      });
    }

    // 库上下文只用于首阶段提示词，续写时不必读盘。
    const vaultContext = startIndex === 0 ? await this.buildVaultContext(concept) : undefined;
    const continuation: ConversationContinuation = {
      providerId: resolved.value.providerId,
      model: resolved.value.model,
      apiFormat: resolved.value.provider.apiFormat,
      history: [],
      responsesOutputHistory: [],
    };
    const useContinuation = resolved.value.capabilities.responseContinuation === true;

    let progressAccumulated = "";
    for (let i = startIndex; i < stages.length; i++) {
      if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "写作任务已取消");
      const stage = stages[i];
      context.updateProgress(`${stage.label}（${i + 1}/${stages.length}）`);

      const prompt = this.deps.promptBuilder.buildWriteStage(stage, {
        concept,
        directoryScheme,
        vaultContext: i === 0 ? vaultContext : undefined,
        existingBody: currentBody || undefined,
      });
      if (!prompt.ok) return prompt;

      const messages: ChatMessage[] = [];
      if (useContinuation && !continuation.previousResponseId && continuation.history?.length) {
        messages.push(...continuation.history);
      }
      messages.push({ role: "user", content: prompt.value });

      progressAccumulated = "";
      const response = await this.deps.llm.chat({
        providerId: resolved.value.providerId,
        providerSnapshot: resolved.value.provider,
        model: resolved.value.model,
        requestLabel: `${concept.type}:${stage.id}`,
        attemptReason: task.attempt > 1 ? "manual-retry" : "initial",
        messages,
        temperature: resolved.value.temperature,
        topP: resolved.value.topP,
        maxTokens: resolved.value.maxTokens,
        reasoning_effort: resolved.value.reasoningEffort,
        thinkingLevel: resolved.value.thinkingLevel,
        thinkingBudget: resolved.value.thinkingBudget,
        serviceTier: resolved.value.serviceTier,
        response_format: this.deps.schemaValidator.getSchema(stage.outputSchemaKey),
        webSearch: resolved.value.capabilities.nativeWebSearch ? { purpose: "write" } : undefined,
        previousResponseId: useContinuation ? continuation.previousResponseId : undefined,
        capabilities: resolved.value.capabilities,
        signal: context.signal,
        onProgress: (delta) => {
          progressAccumulated += delta;
          context.updateProgress(`${stage.label}（${i + 1}/${stages.length}）· 已接收 ${progressAccumulated.length} 字`);
        },
      });
      if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "写作任务已取消");
      if (!response.ok) return response;

      if (useContinuation) {
        if (response.value.responseId) {
          continuation.previousResponseId = response.value.responseId;
        } else {
          continuation.history?.push({ role: "user", content: prompt.value });
          continuation.history?.push({ role: "assistant", content: response.value.content });
        }
      }

      const validated = this.deps.schemaValidator.validate<Record<string, unknown>>(
        stage.outputSchemaKey,
        response.value.content,
      );
      if (!validated.ok) return validated;
      const sanitized = sanitizeStructuredValue(validated.value);
      const rendered = this.deps.renderer.renderStageFields(
        concept.type,
        stage.id as WriteTaskStageId,
        sanitized,
        {
          directoryScheme,
          resolveExisting: (type, name) => {
            // 自动改写链接没有人工确认，英文名也对得上才算同一概念。
            const found = this.findSameNameNote(type, parseConceptName(name), true);
            return found && found.file.path !== file.path ? { path: found.file.path, name: found.name } : undefined;
          },
        },
      );

      // 使用按文件互斥锁渐进写回，保留 frontmatter 与用户已有内容。
      const release = await context.acquireFileLock(file.path);
      try {
        const latest = await this.deps.notesStore.readNote(file);
        if (!latest.ok) return latest;
        const mergedBody = this.deps.renderer.mergeStageBody(
          latest.value.body,
          concept.type,
          stage.id as WriteTaskStageId,
          rendered,
        );
        const header = extractRawFrontmatterBlock(latest.value.raw);
        const nextRaw = this.deps.renderer.renderMarkdown
          ? this.deps.renderer.renderMarkdown(latest.value.frontmatter, mergedBody, latest.value.raw)
          : `${header}${header && !header.endsWith("\n") ? "\n" : ""}${mergedBody}`;
        const writeStatus = await this.deps.notesStore.replaceIfUnchanged(file.path, latest.value.raw, nextRaw);
        if (writeStatus === "missing") return err("E301_FILE_NOT_FOUND", `找不到目标笔记: ${file.path}`);
        if (writeStatus === "conflict") return err("E320_TASK_CONFLICT", `写入期间笔记已被外部修改: ${file.path}`);
        currentBody = mergedBody;
      } finally {
        release();
      }
    }

    // 最终写作阶段完成后标记 status = "draft"
    const releaseStatus = await context.acquireFileLock(file.path);
    try {
      const fmRes = await this.deps.notesStore.updateFrontmatter(file, (fm) => {
        if (fm.status === "seed" || !fm.status) {
          fm.status = "draft";
        }
        fm.updated = formatCRTimestamp();
      });
      if (!fmRes.ok) return fmRes;
    } finally {
      releaseStatus();
    }

    // 后置并行阶段：tag 与 semantic reindex 同时启动；auto-verify 按确认快照决定。
    const postTasks: Promise<unknown>[] = [];

    const tagTaskEnqueue = this.deps.queue.enqueue({
      workflowId: task.workflowId,
      nodeId: task.nodeId,
      stageId: "tag",
      noteTitle: task.noteTitle,
      filePath: file.path,
      conceptType: concept.type,
      payload: {
        name: formatConceptName(concept.name),
        type: concept.type,
        coreDefinition: concept.coreDefinition,
        body: currentBody,
      },
    });
    postTasks.push(
      tagTaskEnqueue.then((res) => {
        if (!res.ok) {
          this.deps.logger.warn("CreateExpandWorkflow", "入队标签任务失败", {
            filePath: file.path,
            error: res.error,
          });
        }
      }),
    );

    if (this.deps.settingsStore.getSettings().enableSemanticIndexing) {
      postTasks.push(
        this.reindexNote(file.path).then((res) => {
          if (!res.ok) {
            this.deps.logger.warn("CreateExpandWorkflow", "写作完成后语义索引失败", {
              filePath: file.path,
              error: res.error,
            });
          }
        }),
      );
    }

    if (enableAutoVerify && this.autoVerifyHandler) {
      postTasks.push(
        this.autoVerifyHandler(file).then((res) => {
          if (!res.ok) {
            this.deps.logger.warn("CreateExpandWorkflow", "自动核查入队失败", {
              filePath: file.path,
              error: res.error,
            });
          }
        }),
      );
    }

    await Promise.allSettled(postTasks);
    return ok(undefined);
  }

  private async restoreConcept(task: TaskRecord, filePath: string): Promise<Result<ConfirmedConcept>> {
    const file = this.deps.notesStore.getFileByCruid(task.nodeId) ?? this.getTFileByPath(filePath);
    if (!file) return err("E301_FILE_NOT_FOUND", `找不到目标笔记: ${filePath}`);
    const read = await this.deps.notesStore.readNote(file);
    if (!read.ok) return read;
    const { frontmatter, body } = read.value;
    return ok({
      type: frontmatter.type,
      name: parseConceptName(frontmatter.name),
      coreDefinition: extractSectionText(body, ["定义"]) ?? "",
      source: "define",
      parents: frontmatter.parents,
    });
  }

  private async executeTagTask(
    task: TaskRecord,
    context: TaskExecutionContext,
  ): Promise<Result<void>> {
    if (!task.filePath) return err("E310_INVALID_STATE", "标签任务缺少文件路径");
    const file = this.deps.notesStore.getFileByCruid(task.nodeId)
      ?? this.getTFileByPath(task.filePath);
    if (!file) return err("E301_FILE_NOT_FOUND", `找不到目标笔记: ${task.filePath}`);

    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "tag");
    if (!resolved.ok) return resolved;

    const payload = task.payload as {
      name?: string;
      type?: CRType;
      coreDefinition?: string;
      body?: string;
    } | undefined;

    let noteBody = payload?.body ?? "";
    let noteName = payload?.name ?? task.noteTitle ?? file.basename;
    let noteType: CRType = payload?.type ?? task.conceptType ?? "entity";
    if (!noteBody) {
      const read = await this.deps.notesStore.readNote(file);
      if (read.ok) {
        noteBody = read.value.body;
        noteName = read.value.frontmatter.name;
        noteType = read.value.frontmatter.type;
      }
    }

    const prompt = this.deps.promptBuilder.buildTag({
      name: noteName,
      type: noteType,
      coreDefinition: payload?.coreDefinition ?? "",
      body: noteBody,
    });
    if (!prompt.ok) return prompt;

    context.updateProgress("正在生成标签与别名");
    let receivedTagChars = 0;
    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: "tag",
      attemptReason: task.attempt > 1 ? "manual-retry" : "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      response_format: this.deps.schemaValidator.getSchema("tag"),
      capabilities: resolved.value.capabilities,
      signal: context.signal,
      onProgress: (delta) => {
        receivedTagChars += delta.length;
        context.updateProgress(`生成标签 · 已接收 ${receivedTagChars} 字符`);
      },
    });
    if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "标签任务已取消");
    if (!response.ok) return response;

    const validated = this.deps.schemaValidator.validate<{ aliases?: string[]; tags?: string[] }>(
      "tag",
      response.value.content,
    );
    if (!validated.ok) return validated;
    const sanitized = sanitizeStructuredValue(validated.value);
    const nextAliases = normalizeAliases(sanitized.aliases);
    const nextTags = normalizeTags(sanitized.tags);

    const release = await context.acquireFileLock(file.path);
    try {
      const updated = await this.deps.notesStore.updateFrontmatter(file, (fm) => {
        const curAliases = Array.isArray(fm.aliases) ? fm.aliases.filter((v): v is string => typeof v === "string") : [];
        const curTags = Array.isArray(fm.tags) ? fm.tags.filter((v): v is string => typeof v === "string") : [];
        fm.aliases = normalizeAliases([...curAliases, ...nextAliases]);
        fm.tags = normalizeTags([...curTags, ...nextTags]);
        fm.updated = formatCRTimestamp();
      });
      if (!updated.ok) return updated;
    } finally {
      release();
    }
    return ok(undefined);
  }

  /** 为首阶段写作构造最多 2 篇父节点摘要 + 最多 60 个同类型节点名。 */
  private async buildVaultContext(concept: ConfirmedConcept): Promise<VaultContextSnapshot> {
    const parentSummaries: VaultContextSnapshot["parentSummaries"] = [];
    const parentTargets = concept.parents.slice(0, MAX_PARENT_SUMMARIES);
    for (const rawParent of parentTargets) {
      const target = extractLinkTarget(rawParent);
      if (!target) continue;
      const parentFile = this.findNoteByTarget(target);
      if (!parentFile) continue;
      const read = await this.deps.notesStore.readNote(parentFile);
      if (!read.ok) continue;
      const definition = extractSectionText(read.value.body, ["定义"]);
      const boundary = extractSectionText(read.value.body, ["边界", "边界条件", "局限性"]);
      const trimmedDef = definition?.slice(0, Math.floor(MAX_PARENT_SUMMARY_CHARS * 0.6));
      const trimmedBoundary = boundary?.slice(0, Math.floor(MAX_PARENT_SUMMARY_CHARS * 0.4));
      parentSummaries.push({
        name: read.value.frontmatter.name || parentFile.basename,
        definition: trimmedDef,
        boundary: trimmedBoundary,
      });
    }

    const selfName = formatConceptName(concept.name);
    const parentKeys = new Set(
      concept.parents
        .map((p) => extractLinkTarget(p).split("/").pop()?.trim().toLowerCase() ?? "")
        .filter(Boolean),
    );
    const directSiblings: string[] = [];
    const otherSameType: string[] = [];
    for (const entry of this.deps.notesStore.listKnowledgeFiles(concept.type)) {
      const name = entry.frontmatter.name;
      if (!name || name === selfName) continue;
      const sharesParent = parentKeys.size > 0 && entry.frontmatter.parents.some((p) => {
        const key = extractLinkTarget(p).split("/").pop()?.trim().toLowerCase() ?? "";
        return key !== "" && parentKeys.has(key);
      });
      if (sharesParent) directSiblings.push(name);
      else otherSameType.push(name);
    }
    const siblingNames = [...directSiblings, ...otherSameType].slice(0, MAX_SIBLING_NAMES);

    return { parentSummaries, siblingNames };
  }

  /**
   * 构造拓展候选：
   * - domain / issue / theory：从结构章节解析直属子项，并标注是否已在库中存在；
   * - entity / mechanism：基于向量相似邻居（可选配合 LLM 抽象建议）。
   */
  async buildExpandCandidates(file: TFile): Promise<Result<ExpandCandidate[]>> {
    const read = await this.deps.notesStore.readNote(file);
    if (!read.ok) return read;
    const { frontmatter, body } = read.value;
    const parentLink = `[[${file.basename}]]`;

    if (frontmatter.type === "domain" || frontmatter.type === "issue" || frontmatter.type === "theory") {
      return ok(this.parseHierarchicalCandidates(file, frontmatter.type, body, parentLink));
    }

    // entity / mechanism：查询相似笔记
    return this.buildAbstractCandidates(file, frontmatter, body, parentLink);
  }

  private parseHierarchicalCandidates(
    source: TFile,
    type: CRType,
    body: string,
    parentLink: string,
  ): ExpandCandidate[] {
    const mappings = HIERARCHICAL_SECTION_TARGETS[type];
    const headingToTarget = new Map<string, CRType>();
    for (const { field, targetType, aliases } of mappings) {
      const heading = FIELD_HEADINGS[field];
      if (heading) headingToTarget.set(heading.toLowerCase(), targetType);
      headingToTarget.set(field.toLowerCase(), targetType);
      for (const alias of aliases ?? []) headingToTarget.set(alias.toLowerCase(), targetType);
    }

    const lines = body.split(/\r?\n/);
    let activeTargetType: CRType | null = null;
    let activeLevel = 0;
    const seenZh = new Map<string, number>();
    const seenEn = new Map<string, number>();
    const hasEn = (c: ConceptName) => /[A-Za-z]/.test(c.english);
    const out: ExpandCandidate[] = [];

    for (const line of lines) {
      const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        if (!activeTargetType || level <= activeLevel) {
          const key = headingMatch[2].trim().toLowerCase();
          activeTargetType = headingToTarget.get(key) ?? null;
          activeLevel = activeTargetType ? level : 0;
        }
        continue;
      }
      if (!activeTargetType) continue;
      const parsed = parseBulletLinkLine(line);
      if (!parsed) continue;
      const baseName = parsed.target.split("/").pop()?.trim() ?? parsed.target;
      if (!baseName) continue;

      const name = parseConceptName(baseName);
      // 过滤「其他… / Other …」类兜底桶，避免无实质边界的杂项壳被批量拓展。
      if (activeTargetType === "domain" && isResidualDomainBucket(name)) continue;

      const zhKey = conceptNameKey(name.chinese);
      const enKey = conceptNameKey(name.english);
      const fullZhKey = zhKey ? `${activeTargetType}::zh::${zhKey}` : "";
      const fullEnKey = enKey.length >= MIN_ENGLISH_ONLY_KEY_LENGTH ? `${activeTargetType}::en::${enKey}` : "";
      const prevIdx =
        (fullZhKey ? seenZh.get(fullZhKey) : undefined) ??
        (fullEnKey ? seenEn.get(fullEnKey) : undefined);

      const linked = this.findNoteByTarget(parsed.target);
      const sameName = linked ? undefined : this.findSameNameNote(activeTargetType, name);
      const exists = Boolean(linked ?? sameName);
      const update = this.planExistingUpdate(source, activeTargetType, linked ?? sameName?.file, sameName && parsed.target);
      const candidate: ExpandCandidate = {
        name,
        type: activeTargetType,
        coreDefinition: parsed.description ?? "",
        source: "hierarchical-expand",
        parents: [parentLink],
        exists,
        ...(update ? { update } : {}),
      };

      if (prevIdx !== undefined) {
        // 同笔记跨组重复出现时合并为一条；后出现的条目若补齐了英文名，则替换先前缺英文的版本。
        if (!hasEn(out[prevIdx].name) && hasEn(name)) {
          out[prevIdx] = candidate;
        } else if (!out[prevIdx].coreDefinition && candidate.coreDefinition) {
          out[prevIdx].coreDefinition = candidate.coreDefinition;
        }
        if (fullZhKey && !seenZh.has(fullZhKey)) seenZh.set(fullZhKey, prevIdx);
        if (fullEnKey && !seenEn.has(fullEnKey)) seenEn.set(fullEnKey, prevIdx);
        continue;
      }

      const idx = out.length;
      out.push(candidate);
      if (fullZhKey) seenZh.set(fullZhKey, idx);
      if (fullEnKey) seenEn.set(fullEnKey, idx);
    }
    return out;
  }

  /** 已有笔记缺少当前笔记这个上级，或正文链接写法对不上时，给出需要的更新；无须改动返回 undefined。 */
  private planExistingUpdate(
    source: TFile,
    type: CRType,
    existing: TFile | undefined,
    brokenTarget?: string,
  ): ExpandNoteUpdate | undefined {
    if (!existing || existing.path === source.path) return undefined;
    // 裸名称可能指向同名的其他类型笔记，不能改它的上级。
    const note = this.deps.notesStore.listKnowledgeFiles(type).find((item) => item.file.path === existing.path);
    if (!note) return undefined;
    const parents = this.planParents(source, existing, note.frontmatter.parents);
    if (!parents && !brokenTarget) return undefined;
    return {
      path: existing.path,
      name: note.frontmatter.name,
      sourcePath: source.path,
      ...(brokenTarget ? { brokenTarget } : {}),
      ...(parents ? { parents } : {}),
    };
  }

  /**
   * 仅当已有笔记尚未设置任何上级时，补上 source 作为上级；
   * 已有明确上级时不再通过拓展自动覆写或追加，避免平行切面（如基础科学、理论物理学、西方哲学）劫持学科主干归属。
   */
  private planParents(source: TFile, existing: TFile, current: string[]): string[] | undefined {
    if (current.length > 0) return undefined;
    const { app, notesStore } = this.deps;
    const sourceId = notesStore.getCruidByPath(source.path);
    const existingId = notesStore.getCruidByPath(existing.path);
    if (!sourceId || !existingId) return undefined;
    if (createAncestorLookup(app, notesStore)(sourceId).has(existingId)) return undefined;
    const next = dropAncestorParents(app, notesStore, [`[[${source.basename}]]`], existing.path);
    return next.length > 0 ? next : undefined;
  }

  private async updateExisting(update: ExpandNoteUpdate): Promise<Result<undefined>> {
    const source = this.getTFileByPath(update.sourcePath);
    const existing = this.getTFileByPath(update.path);
    if (!source || !existing) return err("E301_FILE_NOT_FOUND", `找不到笔记: ${source ? update.path : update.sourcePath}`);
    if (update.parents) {
      const saved = await this.deps.notesStore.updateFrontmatter(existing, (fm) => {
        const current = Array.isArray(fm.parents) ? fm.parents.filter((v): v is string => typeof v === "string") : [];
        // 按写入时的上级重新计算，不覆盖列出候选之后的改动。
        fm.parents = this.planParents(source, existing, current) ?? current;
      });
      if (!saved.ok) return saved;
    }
    if (update.brokenTarget) await this.repointBrokenLinks(source, update.brokenTarget, update);
    return ok(undefined);
  }

  /** 把笔记中指向 brokenTarget 且尚未解析的链接改为指向已有笔记，返回改动的链接写法数。 */
  async repointBrokenLinks(source: TFile, brokenTarget: string, existing: { path: string; name: string }): Promise<number> {
    const { app } = this.deps;
    const cache = app.metadataCache.getFileCache(source);
    const replacements = new Map<string, string>();
    for (const link of [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])]) {
      const next = repointLink(link.original, brokenTarget.replace(/\.md$/i, ""), existing.path, existing.name);
      if (!next || next === link.original) continue;
      if (app.metadataCache.getFirstLinkpathDest?.(extractLinkTarget(link.original), source.path)) continue;
      replacements.set(link.original, next);
    }
    if (replacements.size === 0) return 0;
    await app.vault.process(source, (current) => {
      let next = current;
      for (const [from, to] of replacements) next = next.split(from).join(to);
      return next;
    });
    return replacements.size;
  }

  private async buildAbstractCandidates(
    _file: TFile,
    frontmatter: CRFrontmatter,
    body: string,
    parentLink: string,
  ): Promise<Result<ExpandCandidate[]>> {
    const settings = this.deps.settingsStore.getSettings();
    const embedConfig = this.deps.llm.resolveTaskConfig(settings, "index");
    if (!embedConfig.ok) return embedConfig;

    const cleanBody = this.safeStripForEmbedding(body, frontmatter);
    if (!cleanBody) return err("E101_INVALID_INPUT", "当前笔记正文为空，无法执行抽象拓展");

    const embedRes = await this.deps.llm.embed({
      providerId: embedConfig.value.providerId,
      providerSnapshot: embedConfig.value.provider,
      model: embedConfig.value.model,
      input: cleanBody,
      dimensions: embedConfig.value.embeddingDimension,
    });
    if (!embedRes.ok) return embedRes;

    const searchRes = await this.deps.vectorStore.search(
      frontmatter.type,
      embedRes.value.embedding,
      Math.max(0.3, settings.similarityThreshold - 0.35),
      frontmatter.cruid,
    );
    if (!searchRes.ok) return searchRes;

    const neighbors: Array<{ name: string; path: string; similarity: number }> = [];
    for (const match of searchRes.value.slice(0, 15)) {
      const targetFile = this.deps.notesStore.getFileByCruid(match.uid);
      if (!targetFile) continue;
      neighbors.push({
        name: targetFile.basename,
        path: targetFile.path,
        similarity: match.similarity,
      });
    }

    // 若配置了抽象拓展提示词构建器，则调用 LLM 生成抽象/兄弟建议；否则直接返回相似节点候选。
    if (this.deps.promptBuilder.buildAbstractExpand && neighbors.length > 0) {
      const chatConfig = this.deps.llm.resolveTaskConfig(settings, "define");
      if (chatConfig.ok) {
        const prompt = this.deps.promptBuilder.buildAbstractExpand({
          title: frontmatter.name,
          type: frontmatter.type,
          body: cleanBody,
          neighbors,
        });
        if (prompt.ok) {
          const response = await this.deps.llm.chat({
            providerId: chatConfig.value.providerId,
            providerSnapshot: chatConfig.value.provider,
            model: chatConfig.value.model,
            requestLabel: "abstract-expand",
            attemptReason: "initial",
            messages: [{ role: "user", content: prompt.value }],
            temperature: chatConfig.value.temperature,
            topP: chatConfig.value.topP,
            maxTokens: chatConfig.value.maxTokens,
            capabilities: chatConfig.value.capabilities,
          });
          if (response.ok) {
            const validated = this.deps.schemaValidator.validate<{
              suggestions?: Array<{ name: string; type?: CRType; coreDefinition?: string }>;
            }>("abstract-expand", response.value.content);
            if (validated.ok && Array.isArray(validated.value.suggestions) && validated.value.suggestions.length > 0) {
              return ok(
                validated.value.suggestions.map((item) => {
                  const targetType = item.type && CR_TYPES.includes(item.type) ? item.type : frontmatter.type;
                  const targetName = sanitizeFileName(item.name);
                  return {
                    name: parseConceptName(targetName),
                    type: targetType,
                    coreDefinition: item.coreDefinition ?? "",
                    source: "abstract-expand" as const,
                    parents: [parentLink],
                    exists: Boolean(this.findNoteByTarget(targetName)),
                  };
                }),
              );
            }
          }
        }
      }
    }

    const candidates: ExpandCandidate[] = neighbors.map((neighbor) => ({
      name: parseConceptName(neighbor.name),
      type: frontmatter.type,
      coreDefinition: `相似节点（相似度 ${neighbor.similarity.toFixed(2)}）`,
      source: "abstract-expand",
      parents: [parentLink],
      exists: true,
    }));
    return ok(candidates);
  }

  /** 批量确认拓展候选项：没有笔记的新建，已有笔记的更新上级与链接；单项失败不影响后续项，返回逐项结果。 */
  async confirmExpand(candidates: ExpandCandidate[]): Promise<ExpandConfirmItemResult[]> {
    const results: ExpandConfirmItemResult[] = [];
    for (const candidate of candidates) {
      if (candidate.update) {
        results.push({ candidate, result: await this.updateExisting(candidate.update) });
        continue;
      }
      const result = await this.confirmCreate({
        type: candidate.type,
        name: candidate.name,
        coreDefinition: candidate.coreDefinition,
        source: candidate.source,
        parents: candidate.parents,
      });
      results.push({ candidate, result });
    }
    return results;
  }

  // ============================================================================
  // 语义索引（串行化防并发冲突 + sourceHash 复用）
  // ============================================================================

  /** 预检是否可以刷新单篇向量（语义索引关闭时直接通过）。 */
  canReindex(): Result<void> {
    const settings = this.deps.settingsStore.getSettings();
    if (!settings.enableSemanticIndexing) return ok(undefined);
    const resolved = this.deps.llm.resolveTaskConfig(settings, "index");
    if (!resolved.ok) {
      return err("E102_CONFIG_ERROR", `语义索引嵌入模型不可用: ${resolved.error.message}`, resolved.error.details);
    }
    if (resolved.value.provider.embeddingApiFormat === "disabled") {
      return err("E102_CONFIG_ERROR", "当前服务已禁用嵌入接口，无法刷新向量");
    }
    return ok(undefined);
  }

  /** 串行化单篇向量刷新：多篇笔记同时完成时依次执行，绝不报并发冲突。 */
  reindexNote(filePath: string): Promise<Result<ReindexSingleResult>> {
    const run = this.indexChain.then(() => this.reindexNoteInternal(filePath));
    this.indexChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async reindexNoteInternal(filePath: string): Promise<Result<ReindexSingleResult>> {
    const settings = this.deps.settingsStore.getSettings();
    if (!settings.enableSemanticIndexing) {
      return ok({ indexed: false, reused: false, skipped: true });
    }
    const file = this.getTFileByPath(filePath);
    if (!file) return err("E301_FILE_NOT_FOUND", `找不到笔记文件: ${filePath}`);

    const read = await this.deps.notesStore.readNote(file);
    if (!read.ok) return read;
    const { frontmatter, raw } = read.value;
    if (frontmatter.status !== "draft" && frontmatter.status !== "evergreen") {
      return ok({ indexed: false, reused: false, skipped: true, uid: frontmatter.cruid });
    }

    const embedCfg = this.deps.llm.resolveTaskConfig(settings, "index");
    if (!embedCfg.ok) return embedCfg;
    if (embedCfg.value.provider.embeddingApiFormat === "disabled") {
      return err("E102_CONFIG_ERROR", "当前服务已禁用嵌入接口");
    }

    const semanticText = this.safeStripForEmbedding(raw, frontmatter);
    if (!semanticText) {
      return ok({ indexed: false, reused: false, skipped: true, uid: frontmatter.cruid });
    }

    const sourceHash = sha256Hex(semanticText);
    const profile = this.computeEmbeddingProfile(embedCfg.value.providerId, embedCfg.value.provider.embeddingApiFormat, embedCfg.value.provider.baseUrl, embedCfg.value.embeddingDimension);
    const meta = this.deps.vectorStore.getMeta();
    const compatible =
      !!meta &&
      meta.embeddingProfile === profile &&
      meta.embeddingModel === embedCfg.value.model &&
      (embedCfg.value.embeddingDimension === undefined || meta.dimensions === embedCfg.value.embeddingDimension);

    if (!compatible) {
      const reconfigured = await this.deps.vectorStore.reconfigure(
        profile,
        embedCfg.value.model,
        embedCfg.value.embeddingDimension,
      );
      if (!reconfigured.ok) return reconfigured;
    } else if (this.deps.vectorStore.getSourceHash(frontmatter.cruid) === sourceHash) {
      // 内容哈希与嵌入配置均一致，直接复用已存向量。
      return ok({ indexed: false, reused: true, skipped: false, uid: frontmatter.cruid });
    }

    const embedRes = await this.deps.llm.embed({
      providerId: embedCfg.value.providerId,
      providerSnapshot: embedCfg.value.provider,
      model: embedCfg.value.model,
      input: semanticText,
      dimensions: embedCfg.value.embeddingDimension,
    });
    if (!embedRes.ok) return embedRes;

    const upserted = await this.deps.vectorStore.upsert({
      uid: frontmatter.cruid,
      type: frontmatter.type,
      embedding: embedRes.value.embedding,
      sourceHash,
    });
    if (!upserted.ok) return upserted;

    if (settings.enableDuplicateDetection) {
      const matches = await this.deps.vectorStore.search(
        frontmatter.type,
        embedRes.value.embedding,
        settings.similarityThreshold,
        frontmatter.cruid,
      );
      if (matches.ok) {
        await this.deps.duplicateStore.refreshForNode(frontmatter.cruid, frontmatter.type, matches.value);
      }
    }

    return ok({ indexed: true, reused: false, skipped: false, uid: frontmatter.cruid });
  }

  /** 全量重建向量索引（仍复用哈希未变且配置兼容的向量）。 */
  async rebuildAllVectors(signal?: AbortSignal): Promise<Result<ReindexBatchResult>> {
    return this.runBatchReindex(false, signal);
  }

  /** 仅补齐缺失或已失效的向量。 */
  async backfillMissingVectors(signal?: AbortSignal): Promise<Result<ReindexBatchResult>> {
    return this.runBatchReindex(true, signal);
  }

  private async runBatchReindex(onlyMissing: boolean, signal?: AbortSignal): Promise<Result<ReindexBatchResult>> {
    const ready = this.canReindex();
    if (!ready.ok) return ready;
    const files = this.deps.notesStore
      .listKnowledgeFiles()
      .filter((item) => item.frontmatter.status === "draft" || item.frontmatter.status === "evergreen");

    const summary: ReindexBatchResult = { indexed: 0, reused: 0, skipped: 0, failed: [] };
    for (const item of files) {
      if (signal?.aborted) break;
      if (onlyMissing && this.deps.vectorStore.getSourceHash(item.cruid)) {
        summary.reused += 1;
        continue;
      }
      const res = await this.reindexNote(item.file.path);
      if (!res.ok) {
        summary.failed.push({ path: item.file.path, code: res.error.code, message: res.error.message });
      } else if (res.value.indexed) {
        summary.indexed += 1;
      } else if (res.value.reused) {
        summary.reused += 1;
      } else {
        summary.skipped += 1;
      }
    }
    return ok(summary);
  }

  private computeEmbeddingProfile(
    providerId: string,
    format: string,
    baseUrl: string | undefined,
    dimension: number | undefined,
  ): string {
    if (this.deps.getEmbeddingProfile) return this.deps.getEmbeddingProfile();
    return `${providerId}:${format}:${baseUrl ?? ""}:${dimension ?? "default"}`;
  }

  private safeStripForEmbedding(raw: string, frontmatter?: CRFrontmatter): string {
    try {
      return this.deps.renderer.stripForEmbedding(raw, frontmatter).trim();
    } catch {
      return defaultStripForEmbedding(raw);
    }
  }

  private findNoteByTarget(target: string): TFile | undefined {
    const normalized = normalizePath(target.replace(/\.md$/i, ""));
    const exact = this.getTFileByPath(`${normalized}.md`);
    if (exact) return exact;
    const base = normalized.split("/").pop()?.toLowerCase();
    if (!base) return undefined;
    return this.deps.app.vault.getMarkdownFiles().find(
      (file) => file.basename.toLowerCase() === base,
    );
  }

  /**
   * 查找同类型下名称只是写法或译名不同的已有笔记：
   * 1) 中文名一致：strict 模式下要求英文名不冲突或命中对方别名；
   * 2) 中文译名不同（或一方缺中文名）但规范英文名一致（或命中对方别名）：
   *    两边都有不同中文名时要求英文规范键长度 >= 4，避免短缩写误撞。
   */
  findSameNameNote(type: CRType, name: ConceptName, strict = false): { file: TFile; name: string } | undefined {
    const zh = conceptNameKey(name.chinese);
    const en = conceptNameKey(name.english);
    let fallback: { file: TFile; name: string } | undefined;
    for (const { file, frontmatter } of this.deps.notesStore.listKnowledgeFiles(type)) {
      const other = parseConceptName(frontmatter.name);
      const otherZh = conceptNameKey(other.chinese);
      const otherEn = conceptNameKey(other.english);
      const sameZh = zh !== "" && zh === otherZh;
      const sameZhAlias = zh.length >= 2 && frontmatter.aliases.some((alias) => conceptNameKey(alias) === zh);
      const sameEnDirect = en !== "" && en === otherEn;
      const sameEnAlias = en !== "" && frontmatter.aliases.some((alias) => conceptNameKey(alias) === en);
      const found = { file, name: frontmatter.name };

      if (sameZh) {
        if (sameEnDirect || (!en && !otherEn)) return found;
        const compatible = !en || !otherEn || sameEnAlias;
        if (!strict || compatible) fallback ??= found;
        continue;
      }

      if (sameZhAlias) {
        if (sameEnDirect || sameEnAlias || (!en && !otherEn)) return found;
        if (!strict || !en || !otherEn) fallback ??= found;
        continue;
      }

      const bothHaveDiffZh = zh !== "" && otherZh !== "";
      if (bothHaveDiffZh && en.length < MIN_ENGLISH_ONLY_KEY_LENGTH) continue;
      if (sameEnDirect) return found;
      if (sameEnAlias && en.length >= MIN_ENGLISH_ONLY_KEY_LENGTH) {
        fallback ??= found;
      }
    }
    return fallback;
  }

  private getTFileByPath(filePath: string): TFile | undefined {
    const found = this.deps.app.vault.getAbstractFileByPath(normalizePath(filePath));
    return found instanceof TFile ? found : undefined;
  }
}
