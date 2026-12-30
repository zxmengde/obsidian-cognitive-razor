/**
 * Cognitive Razor 运行时总装配层。
 * 统一连接 src/llm、src/storage、src/content、src/workflows，
 * 并向 src/views 暴露简洁的 SettingsPort 与 WorkbenchPort 门面。
 */

import { readdir } from "node:fs/promises";
import path from "node:path";
import { MarkdownView, Notice, TFile, normalizePath, parseYaml, type App, type EventRef, type Plugin } from "obsidian";
import {
  PromptService,
  applyPatchesAtomically,
  buildSemanticIndexText,
  getDefineResponseFormat,
  getMergeResponseFormat,
  getPatchResponseFormat,
  getTagResponseFormat,
  getWritePhaseResponseFormat,
  locatePatches,
  parseVerifyIssues,
  previewPatchedContent,
  renderStructuredFields,
  setIssueCheckedInText,
  toggleIssueChecked,
  validateDefineOutput,
  validateMergeOutput,
  validatePatchOutput,
  validateTagOutput,
  validateWriteStageOutput,
} from "./content";
import { LlmClient, buildProviderApiUrl } from "./llm";
import { FIELD_HEADINGS, STAGE_LABELS, getWriteStages } from "./shared/stages";
import type {
  CRFrontmatter,
  CRType,
  ConfirmedConcept,
  DuplicateMergeDraft,
  DuplicateMergeImpact,
  DuplicateMergeOperation,
  DuplicateMergePhase,
  DuplicateMergePreview,
  ExpandCandidate,
  PatchPreviewItem,
  PluginSettings,
  ProviderConfig,
  ProviderProbeResult,
  QueueSnapshot,
  Result,
  TaskType,
  VectorMaintenanceReport,
  VerifyIssue,
  WriteTaskStageId,
} from "./shared/types";
import { classifyDuplicatePair, err, extractLinkTarget, formatConceptName, fullySelectedIssues, ok, recommendCanonicalNode, sha256Hex } from "./shared/utils";
import {
  DuplicateStore,
  Logger,
  NotesStore,
  SettingsStore,
  VectorStore,
  backupAndResetData,
  createDuplicateHierarchySnapshot,
} from "./storage";
import type {
  ActiveNoteInfo,
  BackupResetResult,
  ConfirmCreateResult,
  DuplicatePairView,
  ExpandConfirmResult,
  MergeDraftStatus,
  MergeReviewResult,
  PatchApplyResult,
  SettingsPort,
  TaskAvailability,
  VectorActionResult,
  VerifyFixResult,
  WorkbenchPort,
} from "./views";
import {
  CreateExpandWorkflow,
  DuplicateMergeEngine,
  MERGE_DRAFTS_RELATIVE_DIR,
  TaskQueue,
  VerifyCardsWorkflow,
  analyzeMergeReview,
  mergeWorkflowId,
  type PatchPort,
  type PromptBuilderPort,
  type RendererPort,
  type SchemaValidatorPort,
} from "./workflows";

const FRONTMATTER_REGEX = /^---(?:\r\n|\n|\r)[\s\S]*?(?:\r\n|\n|\r)[ \t]*---[ \t]*(?:(?:\r\n|\n|\r)|$)/;

function resolvePluginAbsDir(app: App, manifestDir: string): string {
  const adapter = app.vault.adapter as { getBasePath?: () => string };
  const vaultBase = typeof adapter.getBasePath === "function" ? adapter.getBasePath() : process.cwd();
  return path.isAbsolute(manifestDir) ? manifestDir : path.join(vaultBase, manifestDir);
}

const DEFAULT_EMBEDDING_ENDPOINT = "https://api.openai.com/v1";
const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
const AUTH_QUERY_NAMES = new Set([
  "key", "api_key", "api-key", "apikey", "access_token", "access-token",
  "token", "authorization", "password", "client_secret", "client-secret",
]);

/** 与 v1 vector-config.ts 逐字节一致的非密钥嵌入配置指纹，确保 v1 迁移向量零重算、不被误清。 */
function buildEmbeddingProfile(settings: PluginSettings): { profile: string; model: string; dimensions?: number } {
  const indexCfg = settings.taskModels.index;
  const providerId = indexCfg.providerId.trim() || settings.defaultProviderId.trim();
  const provider = providerId ? settings.providers[providerId] : undefined;
  const model = indexCfg.model.trim() || provider?.defaultEmbedModel?.trim() || DEFAULT_EMBEDDING_MODEL;
  const dimensions = indexCfg.parameters?.embeddingDimension === null
    ? undefined
    : (indexCfg.parameters?.embeddingDimension ?? provider?.parameters?.embeddingDimension);
  let endpoint = "invalid-endpoint";
  let routeQueryHash: string | undefined;
  try {
    const rawUrl = (provider?.baseUrl || DEFAULT_EMBEDDING_ENDPOINT).trim();
    const url = new URL(buildProviderApiUrl(rawUrl, "openai-embeddings", "embeddings"));
    const routeQuery = new URLSearchParams(url.search);
    for (const name of [...routeQuery.keys()]) {
      if (AUTH_QUERY_NAMES.has(name.toLowerCase())) routeQuery.delete(name);
    }
    routeQuery.sort();
    if (routeQuery.size > 0) {
      routeQueryHash = sha256Hex(routeQuery.toString());
    }
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/embeddings$/, "");
    endpoint = url.toString().replace(/\/+$/, "");
  } catch {
    endpoint = "invalid-endpoint";
  }
  const profile = JSON.stringify({
    providerId,
    endpoint,
    apiFormat: provider?.embeddingApiFormat ?? "disabled",
    model,
    ...(routeQueryHash ? { routeQueryHash } : {}),
  });
  return { profile, model, dimensions };
}

function mergeBodySections(
  existingBody: string,
  type: CRType,
  stageId: WriteTaskStageId,
  renderedSection: string,
): string {
  const stage = getWriteStages(type).find((s) => s.id === stageId);
  if (!stage || !renderedSection.trim()) return existingBody;

  const stageHeadings = new Set(stage.fields.map((f) => FIELD_HEADINGS[f] ?? f));
  const lines = existingBody.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const h2 = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
    if (h2) {
      skipping = stageHeadings.has(h2[1].trim());
    }
    if (!skipping) kept.push(line);
  }
  const base = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  const addition = renderedSection.trim();
  if (!base) return `${addition}\n`;
  return `${base}\n\n${addition}\n`;
}

export class PluginRuntime {
  readonly pluginAbsDir: string;
  readonly logger: Logger;
  readonly llm: LlmClient;
  readonly notesStore: NotesStore;
  readonly vectorStore: VectorStore;
  readonly duplicateStore: DuplicateStore;
  readonly promptService: PromptService;
  readonly queue: TaskQueue;
  readonly createExpand: CreateExpandWorkflow;
  readonly verifyCards: VerifyCardsWorkflow;
  readonly mergeEngine: DuplicateMergeEngine;

  private readonly unsubs: Array<() => void> = [];
  private readonly eventRefs: EventRef[] = [];
  private readonly mergeDraftCache = new Map<string, DuplicateMergePreview>();
  private readonly onResetRequest: () => Promise<Result<BackupResetResult>>;
  private readonly onOpenSettings: () => void;
  private thresholdRecomputeTimer: ReturnType<typeof setTimeout> | undefined;
  private ready = false;
  private disposed = false;

  constructor(
    private readonly app: App,
    manifestDir: string,
    readonly settingsStore: SettingsStore,
    callbacks: {
      onResetRequest: () => Promise<Result<BackupResetResult>>;
      onOpenSettings: () => void;
    },
  ) {
    this.pluginAbsDir = resolvePluginAbsDir(app, manifestDir);
    this.onResetRequest = callbacks.onResetRequest;
    this.onOpenSettings = callbacks.onOpenSettings;

    const initialSettings = settingsStore.getSettings();
    this.logger = new Logger(this.pluginAbsDir, { level: initialSettings.logLevel });
    this.llm = new LlmClient({
      getSettings: () => settingsStore.getSettings(),
      logger: this.logger,
    });
    this.notesStore = new NotesStore(app);

    const embedInfo = buildEmbeddingProfile(initialSettings);
    this.vectorStore = new VectorStore(this.pluginAbsDir, {
      profile: embedInfo.profile,
      model: embedInfo.model,
      dimensions: embedInfo.dimensions,
      logger: this.logger,
    });
    this.duplicateStore = new DuplicateStore(this.pluginAbsDir, {
      getThreshold: () => settingsStore.getSettings().similarityThreshold,
      createHierarchySnapshot: createDuplicateHierarchySnapshot(app, this.notesStore),
      logger: this.logger,
    });
    this.promptService = new PromptService({ pluginDir: this.pluginAbsDir });
    this.queue = new TaskQueue({
      pluginDir: this.pluginAbsDir,
      settingsStore,
      logger: this.logger,
      onRateLimitPause: (stageId, count) => {
        const label = STAGE_LABELS[stageId] ?? stageId;
        new Notice(`「${label}」连续 ${count} 次触发限流，已暂停该阶段任务（其他阶段继续运行）；稍后可在任务队列点击「恢复」。`);
      },
    });

    const promptBuilder = this.createPromptBuilderPort();
    const schemaValidator = this.createSchemaValidatorPort();
    const renderer = this.createRendererPort();
    const patchPort = this.createPatchPort();

    this.createExpand = new CreateExpandWorkflow({
      app,
      settingsStore,
      notesStore: this.notesStore,
      vectorStore: this.vectorStore,
      duplicateStore: this.duplicateStore,
      llm: this.llm,
      queue: this.queue,
      promptBuilder,
      schemaValidator,
      renderer,
      logger: this.logger,
      getEmbeddingProfile: () => buildEmbeddingProfile(settingsStore.getSettings()).profile,
    });

    this.verifyCards = new VerifyCardsWorkflow({
      app,
      settingsStore,
      notesStore: this.notesStore,
      llm: this.llm,
      queue: this.queue,
      promptBuilder,
      schemaValidator,
      patchPort,
      logger: this.logger,
      reindexNote: (filePath) => this.createExpand.reindexNote(filePath),
      onPromotionFailed: (title) => {
        new Notice(`「${title}」状态未能自动改为常青，请手动更新 frontmatter，记忆卡片任务仍会继续生成。`);
      },
    });
    this.createExpand.setAutoVerifyHandler((file) => this.verifyCards.startVerify(file));

    this.mergeEngine = new DuplicateMergeEngine({
      pluginDir: this.pluginAbsDir,
      app,
      settingsStore,
      notesStore: this.notesStore,
      vectorStore: this.vectorStore,
      duplicateStore: this.duplicateStore,
      llm: this.llm,
      queue: this.queue,
      promptBuilder,
      schemaValidator,
      logger: this.logger,
      canReindex: () => {
        const s = settingsStore.getSettings();
        if (!s.enableSemanticIndexing) return ok(undefined);
        const resolved = this.llm.resolveTaskConfig(s, "index");
        return resolved.ok ? ok(undefined) : resolved;
      },
      reindexNote: (filePath) => this.createExpand.reindexNote(filePath),
      onBackgroundReindexError: (filePath) => {
        new Notice(`合并已完成，但后台刷新「${path.basename(filePath)}」向量索引失败，可在设置页手动补齐。`);
      },
    });
  }

  get isReady(): boolean {
    return this.ready && !this.disposed;
  }

  async start(): Promise<void> {
    if (this.ready || this.disposed) return;

    this.notesStore.start();
    const promptsRes = await this.promptService.preload();
    if (!promptsRes.ok) {
      this.logger.warn("PluginRuntime", promptsRes.error.message);
    }
    const vecRes = await this.vectorStore.load();
    if (!vecRes.ok) {
      this.logger.warn("PluginRuntime", `向量索引加载警告: ${vecRes.error.message}`);
    }
    await this.duplicateStore.load();
    await this.mergeEngine.initialize();
    await this.loadMergeDraftCache();
    await this.queue.initialize();
    const seenMergeTasks = new Set(
      this.queue.getSnapshot().tasks
        .filter((task) => task.stageId === "merge" && task.state === "completed")
        .map((task) => task.id),
    );

    let lastEmbedKey = JSON.stringify(buildEmbeddingProfile(this.settingsStore.getSettings()));
    let lastThreshold = this.settingsStore.getSettings().similarityThreshold;
    let lastDupEnabled = this.settingsStore.getSettings().enableDuplicateDetection;
    this.unsubs.push(
      this.settingsStore.subscribe((next) => {
        this.logger.setLevel(next.logLevel);
        const info = buildEmbeddingProfile(next);
        const nextKey = JSON.stringify(info);
        if (nextKey !== lastEmbedKey) {
          lastEmbedKey = nextKey;
          void this.vectorStore.reconfigure(info.profile, info.model, info.dimensions);
        }
        if (next.similarityThreshold !== lastThreshold || next.enableDuplicateDetection !== lastDupEnabled) {
          lastThreshold = next.similarityThreshold;
          lastDupEnabled = next.enableDuplicateDetection;
          this.duplicateStore.refreshHierarchy();
          if (next.enableDuplicateDetection) {
            this.scheduleDuplicateRecompute(next.similarityThreshold);
          }
        }
      }),
      this.notesStore.subscribeChange(() => {
        this.duplicateStore.refreshHierarchy();
      }),
      this.queue.subscribe((snap) => {
        const pendingPairs = this.duplicateStore.getPendingPairs();
        for (const task of snap.tasks) {
          if (task.stageId !== "merge" || task.state !== "completed") continue;
          const pairId = pendingPairs.find((p) => mergeWorkflowId(p.id) === task.workflowId)?.id;
          if (!pairId) continue;
          if (!seenMergeTasks.has(task.id)) {
            // 重新生成时缓存里可能还是上一稿，新任务完成后必须重读。
            seenMergeTasks.add(task.id);
            this.mergeDraftCache.delete(pairId);
            void this.refreshMergeDraftForPair(pairId).then(() => {
              if (this.disposed || !this.mergeDraftCache.has(pairId)) return;
              new Notice(`合并稿已生成：${task.noteTitle ?? ""}\n在“相似笔记”中点“查看合并稿”。`);
            });
          } else if (!this.mergeDraftCache.has(pairId)) {
            void this.refreshMergeDraftForPair(pairId);
          }
        }
      }),
    );

    const delRef = this.app.vault.on("delete", (file) => {
      if (!(file instanceof TFile)) return;
      const cruid = this.notesStore.getCruidByPath(file.path);
      if (cruid) {
        void this.vectorStore.delete(cruid);
        void this.duplicateStore.removePairsByNodeId(cruid);
      }
    });
    const renameRef = this.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof TFile)) return;
      const fmCruid: unknown = this.app.metadataCache?.getFileCache?.(file)?.frontmatter?.cruid;
      const cruid =
        this.notesStore.getCruidByPath(file.path) ??
        this.notesStore.getCruidByPath(oldPath) ??
        (typeof fmCruid === "string" ? fmCruid.trim() : "");
      if (cruid) {
        void this.queue.updateFileLocation(cruid, file.path, file.basename);
      }
    });
    this.eventRefs.push(delRef, renameRef);

    this.ready = true;
    this.logger.info("PluginRuntime", "Cognitive Razor 运行时已就绪");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;

    if (this.thresholdRecomputeTimer !== undefined) {
      clearTimeout(this.thresholdRecomputeTimer);
      this.thresholdRecomputeTimer = undefined;
    }

    for (const unsub of this.unsubs) {
      try { unsub(); } catch { /* ignore */ }
    }
    this.unsubs.length = 0;

    for (const ref of this.eventRefs) {
      try { this.app.vault.offref(ref); } catch { /* ignore */ }
    }
    this.eventRefs.length = 0;

    this.mergeEngine.dispose();
    const queueStopped = this.queue.dispose();
    this.llm.dispose();
    await queueStopped;
    this.vectorStore.dispose();
    this.notesStore.dispose();
    await this.logger.dispose();
  }

  /** 阈值变更时基于本地 vectors.bin 防抖重算全库相似对（不发模型请求）。 */
  private scheduleDuplicateRecompute(threshold: number): void {
    if (this.thresholdRecomputeTimer !== undefined) {
      clearTimeout(this.thresholdRecomputeTimer);
    }
    this.thresholdRecomputeTimer = setTimeout(() => {
      this.thresholdRecomputeTimer = undefined;
      if (this.disposed) return;
      void this.recomputeDuplicatesFromVectors(threshold);
    }, 250);
  }

  async recomputeDuplicatesFromVectors(threshold = this.settingsStore.getSettings().similarityThreshold): Promise<Result<number>> {
    const found = await this.vectorStore.findAllPairs(threshold);
    if (!found.ok) {
      this.logger.warn("PluginRuntime", `本地重算相似对失败: ${found.error.message}`);
      return found;
    }
    const saved = await this.duplicateStore.replaceAllPairs(found.value);
    if (!saved.ok) {
      this.logger.warn("PluginRuntime", `保存重算相似对失败: ${saved.error.message}`);
      return saved;
    }
    return ok(found.value.length);
  }

  private async loadMergeDraftCache(): Promise<void> {
    const dir = path.join(this.pluginAbsDir, MERGE_DRAFTS_RELATIVE_DIR);
    try {
      const files = await readdir(dir);
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        const pairId = name.slice(0, -5);
        await this.refreshMergeDraftForPair(pairId);
      }
    } catch {
      // 草稿目录尚未创建
    }
  }

  private async refreshMergeDraftForPair(pairId: string): Promise<void> {
    const draftRes = await this.mergeEngine.loadMergeDraft(pairId);
    if (!draftRes.ok || !draftRes.value) return;
    const draft = draftRes.value;
    const pair = this.duplicateStore.getPair(pairId);
    const canonFile = this.notesStore.getFileByCruid(draft.canonicalNodeId);
    const redFile = this.notesStore.getFileByCruid(draft.redundantNodeId);
    if (!pair || !canonFile || !redFile) return;
    const [canonRead, redRead, impact] = await Promise.all([
      this.notesStore.readNote(canonFile),
      this.notesStore.readNote(redFile),
      this.mergeEngine.previewImpact(pairId, draft.canonicalNodeId),
    ]);
    if (!canonRead.ok || !redRead.ok) return;
    const preview: DuplicateMergePreview = {
      pairId,
      type: pair.type,
      similarity: pair.similarity,
      canonical: {
        nodeId: draft.canonicalNodeId,
        path: canonFile.path,
        content: canonRead.value.raw,
        contentHash: draft.canonicalContentHash,
        frontmatter: canonRead.value.frontmatter,
      },
      redundant: {
        nodeId: draft.redundantNodeId,
        path: redFile.path,
        content: redRead.value.raw,
        contentHash: draft.redundantContentHash,
        frontmatter: redRead.value.frontmatter,
      },
      linkRepairPlan: {
        entries: [],
        replacementCount: impact.ok ? impact.value.linkReplacements : 0,
        skipped: impact.ok ? impact.value.ambiguousLinks : [],
      },
      draft,
    };
    this.mergeDraftCache.set(pairId, preview);
  }

  private createPromptBuilderPort(): PromptBuilderPort {
    return {
      buildDefine: (rawInput) => this.promptService.renderSync("base/operations/define", { CTX_INPUT: rawInput }),
      buildTag: (ctx) => {
        const meta = `概念名称: ${ctx.name}\n类型: ${ctx.type}${ctx.coreDefinition ? `\n核心定义: ${ctx.coreDefinition}` : ""}`;
        return this.promptService.renderSync("base/operations/tag", { CTX_META: meta });
      },
      buildWriteStage: (stage, ctx) => {
        const conceptTitle = formatConceptName(ctx.concept.name);
        const parentsLine = ctx.concept.parents.length > 0 ? `\n父概念: ${ctx.concept.parents.join(", ")}` : "";
        const defLine = ctx.concept.coreDefinition ? `\n核心定义: ${ctx.concept.coreDefinition}` : "";
        const meta = `概念名称: ${conceptTitle}\n类型: ${ctx.concept.type}${parentsLine}${defLine}`;
        const vaultParts: string[] = [];
        if (ctx.vaultContext?.parentSummaries?.length) {
          const lines = ctx.vaultContext.parentSummaries.map((p) => {
            const parts = [p.definition ? `【定义】${p.definition}` : "", p.boundary ? `【边界】${p.boundary}` : ""].filter(Boolean);
            return `- ${p.name}：\n${parts.join("\n")}`;
          });
          vaultParts.push(`直属上位条目口径（供承接范围与避免重复展开；正文中须直接写具体概念名，禁止写作“父节点/父概念/两个父…”）：\n${lines.join("\n")}`);
        }
        if (ctx.vaultContext?.siblingNames?.length) {
          vaultParts.push(`同类型已有节点（引用时优先沿用既有规范名）：${ctx.vaultContext.siblingNames.join("、")}`);
        }
        const vaultContextBlock = stage.id === "core" && vaultParts.length > 0
          ? `<vault_context>\n${vaultParts.join("\n\n")}\n</vault_context>`
          : undefined;
        return this.promptService.renderSync(
          stage.promptTemplateKey,
          { CTX_META: meta, CTX_PREVIOUS: ctx.existingBody ?? "" },
          ["CTX_PREVIOUS"],
          vaultContextBlock,
        );
      },
      buildVerify: (ctx) => {
        const meta = `概念名称: ${ctx.title}\n类型: ${ctx.type}`;
        return this.promptService.renderSync("base/operations/verify", { CTX_META: meta, CTX_CURRENT: ctx.body });
      },
      buildVerifyFix: (ctx) => {
        const formatted = ctx.issues.map((issue, idx) => `${idx + 1}. ${issue.title}\n${issue.rawBlock}`).join("\n\n");
        return this.promptService.renderSync("base/operations/verify-fix", { CTX_BODY: ctx.body, CTX_ISSUES: formatted });
      },
      buildRevise: (ctx) => {
        return this.promptService.renderSync("base/operations/revise", {
          CTX_BODY: ctx.body,
          CTX_INSTRUCTION: ctx.instruction,
        });
      },
      buildCards: (ctx) => {
        return this.promptService.renderSync("base/operations/cards", { CTX_CURRENT: ctx.body });
      },
      buildMerge: (ctx) => {
        const payload = JSON.stringify({
          type: ctx.type,
          sectionOrder: ctx.sectionOrder,
          canonical: {
            nodeId: ctx.canonical.nodeId,
            path: ctx.canonical.path,
            frontmatter: ctx.canonical.frontmatter,
            content: ctx.canonical.content,
          },
          redundant: {
            nodeId: ctx.redundant.nodeId,
            path: ctx.redundant.path,
            frontmatter: ctx.redundant.frontmatter,
            content: ctx.redundant.content,
          },
        }, null, 2);
        return this.promptService.renderSync("base/operations/merge", { CTX_CURRENT: payload });
      },
    };
  }

  private createSchemaValidatorPort(): SchemaValidatorPort {
    return {
      getSchema: (key) => {
        if (key === "define") return getDefineResponseFormat();
        if (key === "tag") return getTagResponseFormat();
        if (key === "verify-fix") return getPatchResponseFormat("verify_fix_patches");
        if (key === "revise") return getPatchResponseFormat("revise_patches");
        if (key === "merge") return getMergeResponseFormat();
        const parts = key.split(":");
        if (parts.length === 2) {
          const res = getWritePhaseResponseFormat(parts[0] as CRType, parts[1] as WriteTaskStageId);
          return res.ok ? res.value : undefined;
        }
        return undefined;
      },
      validate: <T = Record<string, unknown>>(key: string, rawJson: string): Result<T> => {
        if (key === "define") return validateDefineOutput(rawJson) as Result<T>;
        if (key === "tag") return validateTagOutput(rawJson) as Result<T>;
        if (key === "verify-fix" || key === "revise") return validatePatchOutput(rawJson) as Result<T>;
        if (key === "merge") return validateMergeOutput(rawJson) as Result<T>;
        const parts = key.split(":");
        if (parts.length === 2) {
          return validateWriteStageOutput(parts[0] as CRType, parts[1] as WriteTaskStageId, rawJson) as Result<T>;
        }
        return err("E101_INVALID_INPUT", `未知 Schema 键: ${key}`);
      },
    };
  }

  private createRendererPort(): RendererPort {
    return {
      renderStageFields: (type, stageId, data, options) => {
        const stage = getWriteStages(type).find((s) => s.id === stageId);
        const filtered: Record<string, unknown> = {};
        for (const field of stage ? stage.fields : Object.keys(data)) {
          if (Object.hasOwn(data, field)) filtered[field] = data[field];
        }
        const scheme = options?.directoryScheme ?? this.settingsStore.getSettings().directoryScheme;
        return renderStructuredFields({
          type,
          fields: filtered,
          directoryScheme: scheme,
          resolveExisting: options?.resolveExisting,
        });
      },
      mergeStageBody: (existingBody, type, stageId, renderedSection) => {
        return mergeBodySections(existingBody, type, stageId, renderedSection);
      },
      stripForEmbedding: (rawContent, frontmatter) => {
        const fmMatch = FRONTMATTER_REGEX.exec(rawContent);
        const body = fmMatch ? rawContent.slice(fmMatch[0].length) : rawContent;
        if (frontmatter) {
          return buildSemanticIndexText(frontmatter, body);
        }
        let parsedFm: Record<string, unknown> = {};
        if (fmMatch) {
          try {
            const yamlBody = fmMatch[0].replace(/^---\r?\n/, "").replace(/\r?\n[ \t]*---[ \t]*(?:\r?\n)?$/, "");
            const parsed = parseYaml(yamlBody) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedFm = parsed as Record<string, unknown>;
            }
          } catch {
            // 解析失败时按纯正文构造
          }
        }
        return buildSemanticIndexText(
          {
            name: typeof parsedFm.name === "string" ? parsedFm.name : "",
            type: (typeof parsedFm.type === "string" ? parsedFm.type : "domain") as CRType,
            aliases: Array.isArray(parsedFm.aliases) ? parsedFm.aliases.filter((x): x is string => typeof x === "string") : [],
            tags: Array.isArray(parsedFm.tags) ? parsedFm.tags.filter((x): x is string => typeof x === "string") : [],
          },
          body,
        );
      },
    };
  }

  private createPatchPort(): PatchPort {
    return {
      anchorPatches: (rawContent, rawPatches) => locatePatches(rawContent, rawPatches),
      applyPatches: (rawContent, expectedSnapshot, patches, issues) => {
        if (rawContent !== expectedSnapshot) {
          return err("E321_MERGE_CONTENT_CHANGED", "笔记在生成修改建议后已被修改，未写入；请重新生成。");
        }
        const selected = patches.filter((p) => p.applicable && p.selected);
        if (selected.length === 0) {
          return ok({ nextContent: rawContent, appliedCount: 0, resolvedIssueLines: [] });
        }
        const resolvedIndices = fullySelectedIssues(patches);
        let nextContent = previewPatchedContent(rawContent, patches);
        const resolvedIssueLines: number[] = [];
        for (const issueIdx of resolvedIndices) {
          const updated = setIssueCheckedInText(nextContent, issueIdx, true);
          if (updated !== null) {
            nextContent = updated;
            const match = issues?.find((i) => i.index === issueIdx);
            if (match) resolvedIssueLines.push(match.line);
          }
        }
        return ok({ nextContent, appliedCount: selected.length, resolvedIssueLines });
      },
    };
  }

  // ============================================================================
  // UI 门面工厂
  // ============================================================================

  createSettingsPort(): SettingsPort {
    return {
      getSettings: () => this.settingsStore.getSettings(),
      updateSettings: (patch) => this.settingsStore.updateSettings(patch),
      replaceSettings: (next) => this.settingsStore.replaceSettings(next),
      subscribeSettings: (listener) => this.settingsStore.subscribe(listener),
      probeProvider: (provider: ProviderConfig, modelOverride?: string): Promise<ProviderProbeResult> =>
        this.llm.probe(provider, modelOverride),
      exportPublicSettings: () => this.settingsStore.exportPublicSettings(),
      backupAndReset: () => this.onResetRequest(),
      scanVectorMaintenance: async (): Promise<Result<VectorMaintenanceReport>> => {
        const notes = this.notesStore.listKnowledgeFiles();
        const eligible = notes.filter((n) => n.frontmatter.status === "draft" || n.frontmatter.status === "evergreen");
        const validUids = new Set(eligible.map((n) => n.cruid));
        const meta = this.vectorStore.getMeta();
        const indexedUids = new Set((meta?.entries ?? []).map((e) => e.uid));
        const missingNotes = eligible
          .filter((n) => !indexedUids.has(n.cruid))
          .map((n) => ({ uid: n.cruid, path: n.file.path, name: n.frontmatter.name, type: n.frontmatter.type }));
        const staleEntries = (meta?.entries ?? []).filter((e) => !validUids.has(e.uid)).length;
        const legacyFiles = await this.vectorStore.listLegacyVectorFiles();
        return ok({
          indexedEntries: this.vectorStore.getEntryCount(),
          missingNotes,
          staleEntries,
          legacyFilesPendingMigration: legacyFiles.length,
        });
      },
      rebuildVectors: async (): Promise<Result<VectorActionResult>> => {
        const res = await this.createExpand.rebuildAllVectors();
        if (!res.ok) return res;
        return ok({
          indexed: res.value.indexed,
          skipped: res.value.reused + res.value.skipped,
          failed: res.value.failed.length,
        });
      },
      backfillVectors: async (): Promise<Result<VectorActionResult>> => {
        const res = await this.createExpand.backfillMissingVectors();
        if (!res.ok) return res;
        return ok({
          indexed: res.value.indexed,
          skipped: res.value.reused + res.value.skipped,
          failed: res.value.failed.length,
        });
      },
      cleanupLegacyVectors: async (): Promise<Result<VectorActionResult>> => {
        const res = await this.vectorStore.cleanupLegacyVectorFiles();
        if (!res.ok) return res;
        return ok({ indexed: 0, skipped: 0, failed: 0, removed: res.value });
      },
      reindexSingleNote: async (notePath: string): Promise<Result<VectorActionResult>> => {
        const res = await this.createExpand.reindexNote(normalizePath(notePath));
        if (!res.ok) return res;
        return ok({
          indexed: res.value.indexed ? 1 : 0,
          skipped: res.value.skipped || res.value.reused ? 1 : 0,
          failed: 0,
        });
      },
    };
  }

  createWorkbenchPort(): WorkbenchPort {
    return {
      defineConcept: (input, signal) => this.createExpand.defineConcept(input, signal),
      confirmCreate: async (concept: ConfirmedConcept): Promise<Result<ConfirmCreateResult>> => {
        const res = await this.createExpand.confirmCreate(concept);
        if (!res.ok) return res;
        return ok({ file: res.value.file, title: formatConceptName(concept.name) });
      },

      getActiveFile: () => this.app.workspace.getActiveFile(),
      getNoteInfo: async (file: TFile): Promise<ActiveNoteInfo> => {
        const read = await this.notesStore.readNote(file);
        if (!read.ok) {
          return { file, path: file.path, isKnowledgeNote: false };
        }
        const fm: CRFrontmatter = read.value.frontmatter;
        return {
          file,
          path: file.path,
          isKnowledgeNote: true,
          cruid: fm.cruid,
          title: fm.name,
          type: fm.type,
          status: fm.status,
          raw: read.value.raw,
        };
      },
      subscribeActiveFile: (listener) => {
        let lastPath = this.app.workspace.getActiveFile()?.path ?? null;
        const emit = (): void => {
          const next = this.app.workspace.getActiveFile();
          const nextPath = next?.path ?? null;
          if (nextPath === lastPath) return;
          lastPath = nextPath;
          listener(next);
        };
        const r1 = this.app.workspace.on("active-leaf-change", emit);
        const r2 = this.app.workspace.on("file-open", emit);
        return () => {
          this.app.workspace.offref(r1);
          this.app.workspace.offref(r2);
        };
      },
      subscribeNotesChange: (listener) => this.notesStore.subscribeChange(listener),
      openFile: async (filePath: string) => {
        await this.app.workspace.openLinkText(filePath, "", false);
      },
      openSettings: () => this.onOpenSettings(),

      getExpandCandidates: (file) => this.createExpand.buildExpandCandidates(file),
      confirmExpand: async (candidates: ExpandCandidate[]): Promise<Result<ExpandConfirmResult>> => {
        const results = await this.createExpand.confirmExpand(candidates);
        let succeeded = 0;
        let updated = 0;
        const failed: Array<{ name: string; message: string }> = [];
        for (const item of results) {
          if (item.result.ok) {
            if (item.candidate.update) updated += 1;
            else succeeded += 1;
          } else {
            failed.push({ name: formatConceptName(item.candidate.name), message: item.result.error.message });
          }
        }
        return ok({ succeeded, updated, failed });
      },

      getVerifyIssues: async (file: TFile): Promise<VerifyIssue[]> => {
        try {
          const raw = await this.app.vault.cachedRead(file);
          return parseVerifyIssues(raw);
        } catch {
          return [];
        }
      },
      toggleVerifyIssue: (file, idx, checked) => toggleIssueChecked(this.app, file, idx, checked),
      jumpToVerifyIssue: async (file: TFile, issue: VerifyIssue) => {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file);
        const view = leaf.view;
        if (view instanceof MarkdownView && view.editor) {
          const line = Math.max(0, issue.targetLine ?? issue.line);
          view.editor.setCursor({ line, ch: 0 });
          view.editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
        }
      },
      generateVerifyFix: async (file: TFile, issues: VerifyIssue[]): Promise<Result<VerifyFixResult>> => {
        const expectedRaw = await this.app.vault.read(file);
        const res = await this.verifyCards.generateVerifyFixPatches(file, issues);
        if (!res.ok) return res;
        return ok({ expectedRaw, items: res.value });
      },
      generateRevise: async (file: TFile, instruction: string): Promise<Result<VerifyFixResult>> => {
        const expectedRaw = await this.app.vault.read(file);
        const res = await this.verifyCards.generateRevisePatches(file, instruction);
        if (!res.ok) return res;
        return ok({ expectedRaw, items: res.value });
      },
      applyPatches: async (
        file: TFile,
        expectedRaw: string,
        items: PatchPreviewItem[],
        markVerifyIndices?: number[],
      ): Promise<Result<PatchApplyResult>> => {
        const res = await applyPatchesAtomically(this.app, file, expectedRaw, items, markVerifyIndices);
        if (!res.ok) return res;
        if (res.value.appliedCount > 0 && this.settingsStore.getSettings().enableSemanticIndexing) {
          void this.createExpand.reindexNote(file.path);
        }
        return ok({
          appliedCount: res.value.appliedCount,
          skippedCount: items.length - res.value.appliedCount,
        });
      },
      startVerify: async (file: TFile): Promise<Result<void>> => {
        const res = await this.verifyCards.startVerify(file);
        return res.ok ? ok(undefined) : res;
      },
      startCards: async (file: TFile): Promise<Result<void>> => {
        const res = await this.verifyCards.startCards(file);
        if (!res.ok) return res;
        if (res.value.warning) new Notice(res.value.warning);
        return ok(undefined);
      },

      getQueueSnapshot: (): QueueSnapshot => this.queue.getSnapshot(),
      subscribeQueue: (listener) => this.queue.subscribe(listener),
      pauseQueue: async () => { await this.queue.pause(); },
      resumeQueue: async () => { await this.queue.resume(); },
      resumeStage: async (stageId) => { await this.queue.resumeStage(stageId); },
      cancelTask: async (id) => {
        const res = await this.queue.cancel(id);
        return res.ok ? ok(undefined) : res;
      },
      retryTask: async (id, confirmUncertain) => {
        const res = await this.queue.retry(id, { confirmUncertain });
        return res.ok ? ok(undefined) : res;
      },
      retryAllFailed: () => this.queue.retryAllFailed(),
      removeTask: async (id) => {
        const res = await this.queue.remove(id);
        return res.ok ? ok(undefined) : res;
      },
      clearTerminalTasks: () => this.queue.clearTerminal(),

      getPendingDuplicates: (): DuplicatePairView[] => {
        const readParentLabels = (file: TFile | undefined): string[] => {
          if (!file) return [];
          const raw: unknown = this.app.metadataCache?.getFileCache?.(file)?.frontmatter?.parents;
          if (!raw) return [];
          const list = Array.isArray(raw) ? raw : [raw];
          return list
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => {
              const target = extractLinkTarget(item);
              return (target.split("/").pop() ?? target).trim();
            })
            .filter(Boolean);
        };
        const backlinkCountByPath = new Map<string, number>();
        const resolvedLinks = this.app.metadataCache?.resolvedLinks ?? {};
        for (const targets of Object.values(resolvedLinks)) {
          for (const targetPath of Object.keys(targets ?? {})) {
            backlinkCountByPath.set(targetPath, (backlinkCountByPath.get(targetPath) ?? 0) + 1);
          }
        }
        const pairs = this.duplicateStore.getPendingPairs();
        const tasks = this.queue.getSnapshot().tasks;
        return pairs.map((pair) => {
          const fileA = this.notesStore.getFileByCruid(pair.nodeIdA);
          const fileB = this.notesStore.getFileByCruid(pair.nodeIdB);
          const nameA = fileA?.basename ?? pair.nodeIdA;
          const nameB = fileB?.basename ?? pair.nodeIdB;
          const parentsA = readParentLabels(fileA);
          const parentsB = readParentLabels(fileB);
          const wfId = mergeWorkflowId(pair.id);
          const mergeTask = [...tasks]
            .reverse()
            .find((t) => t.stageId === "merge" && (t.workflowId === wfId || t.payload?.pairId === pair.id));
          let draftStatus: "generating" | "ready" | undefined;
          let draftTaskId: string | undefined;
          if (mergeTask && (mergeTask.state === "running" || mergeTask.state === "pending")) {
            draftStatus = "generating";
            draftTaskId = mergeTask.id;
          } else if (this.mergeDraftCache.has(pair.id) || mergeTask?.state === "completed") {
            draftStatus = "ready";
            draftTaskId = mergeTask?.id;
          }
          const cls = classifyDuplicatePair({
            nameA,
            nameB,
            parentsA,
            parentsB,
            similarity: pair.similarity,
            hasDraft: Boolean(draftStatus),
          });
          const rec = recommendCanonicalNode({
            type: pair.type,
            nodeIdA: pair.nodeIdA,
            nameA,
            nodeIdB: pair.nodeIdB,
            nameB,
            backlinkCountA: fileA ? (backlinkCountByPath.get(fileA.path) ?? 0) : 0,
            backlinkCountB: fileB ? (backlinkCountByPath.get(fileB.path) ?? 0) : 0,
          });
          return {
            pair,
            nameA,
            nameB,
            pathA: fileA?.path ?? "",
            pathB: fileB?.path ?? "",
            parentsA,
            parentsB,
            category: cls.category,
            lexicalDuplicate: cls.lexicalDuplicate,
            recommendedCanonicalNodeId: rec.canonicalNodeId,
            ...(rec.reason ? { recommendedCanonicalReason: rec.reason } : {}),
            draftStatus,
            draftTaskId,
          };
        });
      },
      subscribeDuplicates: (listener) => this.duplicateStore.subscribe(listener),
      dismissDuplicate: (pairId) => this.duplicateStore.dismissPair(pairId),
      dismissDuplicates: (pairIds) => this.duplicateStore.dismissPairs(pairIds),
      previewMergeImpact: (pairId, canonicalNodeId): Promise<Result<DuplicateMergeImpact>> => {
        const pair = this.duplicateStore.getPair(pairId);
        let target = canonicalNodeId ?? "";
        if (!target && pair) {
          const fileA = this.notesStore.getFileByCruid(pair.nodeIdA);
          const fileB = this.notesStore.getFileByCruid(pair.nodeIdB);
          const resolvedLinks = this.app.metadataCache?.resolvedLinks ?? {};
          const countLinks = (p: string | undefined) => {
            if (!p) return 0;
            let cnt = 0;
            for (const targets of Object.values(resolvedLinks)) {
              if (targets && Object.prototype.hasOwnProperty.call(targets, p)) cnt += 1;
            }
            return cnt;
          };
          target = recommendCanonicalNode({
            type: pair.type,
            nodeIdA: pair.nodeIdA,
            nameA: fileA?.basename ?? pair.nodeIdA,
            nodeIdB: pair.nodeIdB,
            nameB: fileB?.basename ?? pair.nodeIdB,
            backlinkCountA: countLinks(fileA?.path),
            backlinkCountB: countLinks(fileB?.path),
          }).canonicalNodeId;
        }
        return this.mergeEngine.previewImpact(pairId, target);
      },
      startMergeDraft: async (pairId, canonicalNodeId) => {
        this.mergeDraftCache.delete(pairId);
        const res = await this.mergeEngine.startMergeDraft(pairId, canonicalNodeId);
        if (!res.ok) return res;
        return ok({ taskId: res.value.taskId });
      },
      getMergeDraft: (pairId): MergeDraftStatus => {
        const tasks = this.queue.getSnapshot().tasks;
        const wfId = mergeWorkflowId(pairId);
        const mergeTask = [...tasks]
          .reverse()
          .find((t) => t.stageId === "merge" && (t.workflowId === wfId || t.payload?.pairId === pairId));
        if (mergeTask && (mergeTask.state === "running" || mergeTask.state === "pending")) {
          return { state: "generating", taskId: mergeTask.id, startedAt: mergeTask.startedAt ?? mergeTask.createdAt };
        }
        const cached = this.mergeDraftCache.get(pairId);
        if (cached) {
          return { state: "ready", taskId: mergeTask?.id, preview: cached };
        }
        if (mergeTask?.state === "failed" || mergeTask?.state === "interrupted") {
          return { state: "failed", taskId: mergeTask.id, errorMessage: mergeTask.error?.message };
        }
        if (mergeTask?.state === "cancelled") {
          return { state: "cancelled", taskId: mergeTask.id };
        }
        return { state: "idle" };
      },
      analyzeMergeReview: (sourceContent: string, draftBody: string): MergeReviewResult => {
        const report = analyzeMergeReview(sourceContent, "", draftBody);
        return {
          lines: report.canonical.lines.map((l) => ({ text: l.text, missing: l.status === "missing" })),
          missingLines: report.canonical.missingLines,
          missingFacts: report.canonical.missingFacts,
        };
      },
      confirmMerge: async (
        pairId: string,
        _preview: DuplicateMergePreview,
        editedDraft: DuplicateMergeDraft,
        onPhase?: (phase: DuplicateMergePhase) => void,
      ): Promise<Result<DuplicateMergeOperation>> => {
        const res = await this.mergeEngine.confirmMerge(editedDraft, onPhase);
        if (res.ok) {
          this.mergeDraftCache.delete(pairId);
        }
        return res;
      },
      getRecoveryOperations: () => this.mergeEngine.getRecoveryOperations(),
      resumeMerge: (operationId) => this.mergeEngine.resumeMerge(operationId),
      discardRecovery: (operationId) => this.mergeEngine.discardRecovery(operationId),

      getTaskAvailability: (taskType: TaskType): TaskAvailability => {
        const resolved = this.llm.resolveTaskConfig(this.settingsStore.getSettings(), taskType);
        return resolved.ok ? { available: true } : { available: false, reason: resolved.error.message };
      },
    };
  }
}

export async function runBackupAndReset(
  app: App,
  manifestDir: string,
  settingsStore: SettingsStore,
  stopRuntime: () => Promise<void>,
): Promise<Result<BackupResetResult>> {
  await stopRuntime();
  const absDir = resolvePluginAbsDir(app, manifestDir);
  const res = await backupAndResetData(app.vault, absDir, settingsStore.getSettings());
  if (!res.ok) return res;
  await settingsStore.resetToDefaults();
  return ok({ backupPath: res.value.backupDir });
}

export type PluginHost = Plugin;
