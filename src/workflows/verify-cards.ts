/**
 * Verify, VerifyFix, Revise, and Flashcard Generation workflows.
 */

import { TFile, normalizePath } from "obsidian";
import type { App } from "obsidian";
import { CR_TYPES, DEFAULT_MODEL_CAPABILITIES } from "../shared/types";
import type {
  CRFrontmatter,
  CRType,
  ILlmClient,
  ILogger,
  INotesStore,
  ISettingsStore,
  PatchPreviewItem,
  PluginSettings,
  ResolvedTaskConfig,
  Result,
  TaskRecord,
  UrlCitation,
  VerifyFixPatch,
  VerifyIssue,
} from "../shared/types";
import {
  err,
  generateUuid,
  makeVerificationReportBlock,
  ok,
  sanitizeModelOutput,
  sanitizeStructuredValue,
  stripVerifyReport,
} from "../shared/utils";
import type { PatchPort, PromptBuilderPort, SchemaValidatorPort } from "./create-expand";
import type { TaskExecutionContext, TaskQueue } from "./queue";

const FRONTMATTER_REGEX = /^---(?:\r\n|\n|\r)[\s\S]*?(?:\r\n|\n|\r)[ \t]*---[ \t]*(?:(?:\r\n|\n|\r)|$)/;

export interface VerifyCardsDeps {
  app: App;
  settingsStore: ISettingsStore;
  notesStore: INotesStore;
  llm: ILlmClient;
  queue: TaskQueue;
  promptBuilder: PromptBuilderPort;
  schemaValidator: SchemaValidatorPort;
  patchPort: PatchPort;
  logger: ILogger;
  /** 可选：正文局部修改后在后台刷新向量。 */
  reindexNote?: (filePath: string) => Promise<Result<unknown>>;
  onPromotionFailed?: (noteTitle: string, error: unknown) => void;
}

export interface StartCardsResult {
  taskId: string;
  targetPath: string;
  warning?: string;
}

export interface ApplyPatchesResult {
  appliedCount: number;
  resolvedIssueLines: number[];
}

export function isSafeVaultPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value !== value.trim()) return false;
  if (/[\\:]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) <= 31) return false;
  }
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** 计算知识库源路径对应的镜像 `-decks.md` 卡片路径。 */
export function computeCardsTargetPath(
  filePath: string,
  cardsSourceRoot: string,
  cardsTargetRoot: string,
): Result<string> {
  const src = normalizePath(filePath);
  const root = normalizePath(cardsSourceRoot).replace(/\/+$/, "");
  const dst = normalizePath(cardsTargetRoot).replace(/\/+$/, "");
  if (!isSafeVaultPath(src) || !isSafeVaultPath(root) || !isSafeVaultPath(dst) || !src.endsWith(".md")) {
    return err("E101_INVALID_INPUT", "源笔记或卡片目录路径不合法");
  }
  if (!src.startsWith(`${root}/`)) {
    return err("E101_INVALID_INPUT", `源笔记必须位于配置的知识库目录（${root}）内`);
  }
  const relative = src.slice(root.length + 1, -3);
  const targetPath = normalizePath(`${dst}/${relative}-decks.md`);
  if (targetPath.toLowerCase() === src.toLowerCase()) {
    return err("E101_INVALID_INPUT", "卡片目标路径不能与源笔记相同");
  }
  return ok(targetPath);
}

/**
 * 将带偏移信息的引用链接安全插入核查报告正文；
 * 无偏移信息的引用追加至文末参考来源列表。
 */
export function applyPositionedCitations(content: string, citations?: UrlCitation[]): string {
  if (!citations || citations.length === 0) return content;
  const positioned = citations
    .filter(
      (c): c is UrlCitation & { endIndex: number } =>
        typeof c.endIndex === "number" &&
        Number.isInteger(c.endIndex) &&
        c.endIndex >= 0 &&
        c.endIndex <= content.length &&
        typeof c.url === "string" &&
        c.url.trim().length > 0,
    )
    .sort((a, b) => b.endIndex - a.endIndex);

  let out = content;
  const usedUrls = new Set<string>();
  const insertedEndIndices = new Set<number>();

  for (const cite of positioned) {
    const url = cite.url.trim();
    if (insertedEndIndices.has(cite.endIndex)) {
      out = `${out.slice(0, cite.endIndex)} [${cite.title?.trim() || "来源"}](${url})${out.slice(cite.endIndex)}`;
    } else {
      insertedEndIndices.add(cite.endIndex);
      const label = cite.title?.trim() || "来源";
      out = `${out.slice(0, cite.endIndex)} [${label}](${url})${out.slice(cite.endIndex)}`;
    }
    usedUrls.add(url);
  }

  const unpositioned = citations.filter(
    (c) => typeof c.url === "string" && c.url.trim().length > 0 && !usedUrls.has(c.url.trim()),
  );
  if (unpositioned.length > 0) {
    const seen = new Set<string>();
    const refs: string[] = [];
    for (const cite of unpositioned) {
      const url = cite.url.trim();
      if (seen.has(url)) continue;
      seen.add(url);
      refs.push(`- [${cite.title?.trim() || url}](${url})`);
    }
    if (refs.length > 0) {
      out = `${out.trimEnd()}\n\n### 参考来源\n${refs.join("\n")}`;
    }
  }
  return out;
}

/**
 * 独立解析卡片任务模型：
 * 若 taskModels.cards 的服务与模型均留空，仅继承全局默认服务与默认聊天模型，
 * 绝不继承其他任务的专用覆盖。
 */
export function resolveCardsTaskConfig(
  settings: PluginSettings,
  llm: ILlmClient,
): Result<ResolvedTaskConfig> {
  const override = settings.taskModels.cards;
  const hasExplicit = !!(override?.providerId?.trim() || override?.model?.trim());
  if (hasExplicit) {
    return llm.resolveTaskConfig(settings, "cards");
  }
  const defaultProviderId = settings.defaultProviderId?.trim();
  if (!defaultProviderId) {
    return err("E102_CONFIG_ERROR", "请先选择默认服务和聊天模型，或配置记忆卡片的任务覆盖");
  }
  const provider = settings.providers[defaultProviderId];
  if (!provider || provider.enabled === false || provider.apiFormat === "disabled") {
    return err("E102_CONFIG_ERROR", `默认服务（${defaultProviderId}）不可用，请检查服务设置`);
  }
  const model = provider.defaultChatModel?.trim();
  if (!model) {
    return err("E102_CONFIG_ERROR", `默认服务（${defaultProviderId}）未配置默认聊天模型`);
  }
  const mergedCaps = {
    ...DEFAULT_MODEL_CAPABILITIES,
    ...(provider.capabilities ?? {}),
    ...(override?.capabilities ?? {}),
  };
  return ok({
    providerId: defaultProviderId,
    model,
    provider: { ...provider },
    capabilities: mergedCaps,
    temperature: provider.parameters?.temperature,
    topP: provider.parameters?.topP,
    reasoningEffort: provider.parameters?.reasoning_effort,
    thinkingLevel: provider.parameters?.thinkingLevel,
    thinkingBudget: provider.parameters?.thinkingBudget,
    serviceTier: provider.parameters?.serviceTier,
    maxTokens: provider.parameters?.maxTokens,
  });
}

function stripFrontmatter(raw: string): string {
  return raw.replace(FRONTMATTER_REGEX, "");
}

type VerifyPayload = {
  filePath: string;
  title: string;
  type: CRType;
  body: string;
  presentation?: PluginSettings["verifyReportPresentation"];
};

type CardsPayload = {
  sourcePath: string;
  targetPath: string;
  title: string;
  noteType: CRType;
  body: string;
  modelConfig?: ResolvedTaskConfig;
};

export class VerifyCardsWorkflow {
  private readonly deps: VerifyCardsDeps;
  private readonly cardStartsInFlight = new Set<string>();

  constructor(deps: VerifyCardsDeps) {
    this.deps = deps;
    this.deps.queue.registerExecutor("verify", (task, ctx) => this.executeVerifyTask(task, ctx));
    this.deps.queue.registerExecutor("cards", (task, ctx) => this.executeCardsTask(task, ctx));
  }

  /** 启动事实核查：捕获当前笔记快照并入队 verify 任务。 */
  async startVerify(file: TFile): Promise<Result<string>> {
    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "verify");
    if (!resolved.ok) {
      return err("E102_CONFIG_ERROR", `核查任务模型不可用: ${resolved.error.message}`, resolved.error.details);
    }

    const read = await this.deps.notesStore.readNote(file);
    if (!read.ok) return read;
    const { frontmatter } = read.value;
    const snapshot = this.buildVerifyPayload(file, read.value);
    if (!snapshot.ok) return snapshot;

    const workflowId = `verify-${generateUuid()}`;
    return this.deps.queue.enqueue({
      workflowId,
      nodeId: frontmatter.cruid,
      stageId: "verify",
      noteTitle: frontmatter.name,
      filePath: file.path,
      conceptType: frontmatter.type,
      payload: { ...snapshot.value, presentation: settings.verifyReportPresentation },
    });
  }

  private buildVerifyPayload(
    file: TFile,
    note: { frontmatter: CRFrontmatter; body: string },
  ): Result<VerifyPayload> {
    const { frontmatter, body } = note;
    if (!frontmatter.cruid || !CR_TYPES.includes(frontmatter.type)) {
      return err("E101_INVALID_INPUT", "只能核查合法的 Cognitive Razor 知识节点");
    }
    const cleanBody = stripVerifyReport(body).trim();
    if (!cleanBody) {
      return err("E101_INVALID_INPUT", "当前笔记正文为空，无法执行核查");
    }
    return ok({ filePath: file.path, title: frontmatter.name, type: frontmatter.type, body: cleanBody });
  }

  private async executeVerifyTask(
    task: TaskRecord,
    context: TaskExecutionContext,
  ): Promise<Result<void>> {
    let payload = task.payload as VerifyPayload | undefined;
    const targetPath = payload?.filePath ?? task.filePath;
    if (!targetPath) return err("E310_INVALID_STATE", "核查任务缺少文件路径，请重新发起核查");
    const file = this.deps.notesStore.getFileByCruid(task.nodeId)
      ?? this.getTFileByPath(targetPath);
    if (!file) return err("E301_FILE_NOT_FOUND", `找不到目标笔记: ${targetPath}`);
    if (!payload) {
      // 队列文件不保存 payload，重启后按笔记当前内容重建。
      const read = await this.deps.notesStore.readNote(file);
      if (!read.ok) return read;
      const restored = this.buildVerifyPayload(file, read.value);
      if (!restored.ok) return restored;
      payload = restored.value;
    }

    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "verify");
    if (!resolved.ok) return resolved;

    const prompt = this.deps.promptBuilder.buildVerify({
      title: payload.title,
      type: payload.type,
      body: payload.body,
    });
    if (!prompt.ok) return prompt;

    context.updateProgress("正在执行事实核查");
    let received = 0;
    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: "verify",
      attemptReason: task.attempt > 1 ? "manual-retry" : "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      webSearch: resolved.value.capabilities.nativeWebSearch ? { purpose: "verify" } : undefined,
      capabilities: resolved.value.capabilities,
      signal: context.signal,
      onProgress: (delta) => {
        received += delta.length;
        context.updateProgress(`事实核查中 · 已接收 ${received} 字`);
      },
    });
    if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "核查任务已取消");
    if (!response.ok) return response;

    const cleaned = sanitizeModelOutput(response.value.content).trim();
    const withCitations = applyPositionedCitations(cleaned, response.value.citations);
    const presentation = payload.presentation ?? settings.verifyReportPresentation;
    const reportBlock = makeVerificationReportBlock(withCitations, Date.now(), presentation);

    const release = await context.acquireFileLock(file.path);
    try {
      // notesStore.writeVerifiedReport 仅替换标记块并置 status = "evergreen"，保留标记块外的新编辑。
      const written = await this.deps.notesStore.writeVerifiedReport(file, reportBlock);
      if (!written.ok) return written;
    } finally {
      release();
    }
    return ok(undefined);
  }

  /** 按核查问题生成局部修改补丁（复用 write 模型，强制关闭联网与续传）。 */
  async generateVerifyFixPatches(
    file: TFile,
    issues: VerifyIssue[],
    signal?: AbortSignal,
  ): Promise<Result<PatchPreviewItem[]>> {
    if (issues.length === 0) return err("E101_INVALID_INPUT", "当前没有未处理的核查问题");
    return this.generatePatchesInternal(file, "verify-fix", (editableBody) =>
      this.deps.promptBuilder.buildVerifyFix({ body: editableBody, issues }),
    issues, signal);
  }

  /** 按用户修订指令生成局部修改补丁（复用 write 模型，强制关闭联网与续传）。 */
  async generateRevisePatches(
    file: TFile,
    instruction: string,
    signal?: AbortSignal,
  ): Promise<Result<PatchPreviewItem[]>> {
    const trimmed = instruction.trim();
    if (!trimmed) return err("E101_INVALID_INPUT", "请输入需要修改或补充的内容说明");
    return this.generatePatchesInternal(file, "revise", (editableBody) =>
      this.deps.promptBuilder.buildRevise({ body: editableBody, instruction: trimmed }),
    undefined, signal);
  }

  private async generatePatchesInternal(
    file: TFile,
    mode: "verify-fix" | "revise",
    buildPrompt: (editableBody: string) => Result<string>,
    issues: VerifyIssue[] | undefined,
    signal?: AbortSignal,
  ): Promise<Result<PatchPreviewItem[]>> {
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "生成修改建议已取消");
    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "write");
    if (!resolved.ok) {
      return err("E102_CONFIG_ERROR", `撰写任务模型不可用: ${resolved.error.message}`, resolved.error.details);
    }

    const read = await this.deps.notesStore.readNote(file);
    if (!read.ok) return read;
    const raw = read.value.raw;
    const editableBody = stripVerifyReport(stripFrontmatter(raw)).trim();
    if (!editableBody) return err("E101_INVALID_INPUT", "当前笔记正文为空，无法生成修改建议");

    const prompt = buildPrompt(editableBody);
    if (!prompt.ok) return prompt;

    // 局部修改强制禁用联网搜索与会话续传。
    const strictCapabilities = {
      ...resolved.value.capabilities,
      nativeWebSearch: false,
      responseContinuation: false,
    };

    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: mode,
      attemptReason: "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      response_format: this.deps.schemaValidator.getSchema("verify-fix"),
      capabilities: strictCapabilities,
      signal,
    });
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "生成修改建议已取消");
    if (!response.ok) return response;

    const validated = this.deps.schemaValidator.validate<{ patches: VerifyFixPatch[] }>(
      "verify-fix",
      response.value.content,
    );
    if (!validated.ok) return validated;
    const sanitized = sanitizeStructuredValue(validated.value);
    const rawPatches = Array.isArray(sanitized.patches) ? sanitized.patches : [];
    // 提示词只按未处理的问题从 1 编号，审阅和写回使用完整报告中的序号。
    const normalizedPatches = rawPatches.map(({ issueIndex, ...patch }) => {
      const issue = issueIndex === undefined ? undefined : issues?.[issueIndex - 1];
      return issue ? { ...patch, issueIndex: issue.index } : patch;
    });

    const anchored = this.deps.patchPort.anchorPatches(raw, normalizedPatches, issues);
    return ok(anchored);
  }

  /** 在原子 Vault.process 内校验快照并应用勾选的局部修改补丁。 */
  async applyPatches(
    file: TFile,
    expectedSnapshot: string,
    patches: PatchPreviewItem[],
    issues?: VerifyIssue[],
  ): Promise<Result<ApplyPatchesResult>> {
    let outcome: Result<{ nextContent: string; appliedCount: number; resolvedIssueLines: number[] }> | null = null;

    try {
      await this.deps.app.vault.process(file, (current) => {
        const res = this.deps.patchPort.applyPatches(current, expectedSnapshot, patches, issues);
        outcome = res;
        return res.ok ? res.value.nextContent : current;
      });
    } catch (cause) {
      return err("E303_STORAGE_ERROR", `写入修改补丁失败: ${file.path}`, cause);
    }

    const finalOutcome = outcome as Result<{ nextContent: string; appliedCount: number; resolvedIssueLines: number[] }> | null;
    if (!finalOutcome) {
      return err("E320_TASK_CONFLICT", "生成建议后笔记已被修改，请重新生成");
    }
    if (!finalOutcome.ok) return finalOutcome;
    if (finalOutcome.value.appliedCount > 0 && this.deps.reindexNote) {
      // 后台异步刷新向量，不影响已写回的正文。
      void this.deps.reindexNote(file.path).catch((cause) => {
        this.deps.logger.warn("VerifyCardsWorkflow", "补丁应用后向量刷新失败", {
          filePath: file.path,
          cause: String(cause),
        });
      });
    }
    return ok({
      appliedCount: finalOutcome.value.appliedCount,
      resolvedIssueLines: finalOutcome.value.resolvedIssueLines,
    });
  }

  /**
   * 启动记忆卡片生成：
   * 1) 校验合法知识节点、镜像目标路径及卡片模型（仅继承全局默认）；
   * 2) 入队 cards 任务（入队失败绝不修改笔记状态）；
   * 3) 入队成功后立即调用 markEvergreen，不等待 LLM 完成；改状态失败仅返回 warning。
   */
  async startCards(file: TFile): Promise<Result<StartCardsResult>> {
    const key = normalizePath(file.path).toLowerCase();
    if (this.cardStartsInFlight.has(key)) {
      return err("E320_TASK_CONFLICT", "当前笔记的卡片任务正在提交");
    }
    const existingActive = this.deps.queue.getSnapshot().tasks.some(
      (task) =>
        task.stageId === "cards" &&
        task.filePath &&
        normalizePath(task.filePath).toLowerCase() === key &&
        (task.state === "pending" || task.state === "running"),
    );
    if (existingActive) {
      return err("E320_TASK_CONFLICT", "当前笔记已有卡片任务在队列中");
    }

    this.cardStartsInFlight.add(key);
    try {
      const settings = this.deps.settingsStore.getSettings();
      const modelConfig = resolveCardsTaskConfig(settings, this.deps.llm);
      if (!modelConfig.ok) return modelConfig;

      const read = await this.deps.notesStore.readNote(file);
      if (!read.ok) return read;
      const { frontmatter } = read.value;
      const snapshot = this.buildCardsPayload(file, read.value, settings);
      if (!snapshot.ok) return snapshot;

      const workflowId = `cards-${generateUuid()}`;
      const enqueued = await this.deps.queue.enqueue({
        workflowId,
        nodeId: frontmatter.cruid,
        stageId: "cards",
        noteTitle: frontmatter.name,
        filePath: file.path,
        conceptType: frontmatter.type,
        payload: { ...snapshot.value, modelConfig: modelConfig.value },
      });
      if (!enqueued.ok) return enqueued;

      // 入队成功后立即标记 evergreen（不等待 LLM 完成）。
      let warning: string | undefined;
      if (frontmatter.status !== "evergreen") {
        try {
          const promoted = await this.deps.notesStore.markEvergreen(file);
          if (!promoted.ok) {
            warning = `卡片任务已入队，但标记 evergreen 失败：${promoted.error.message}，请手动修改状态`;
            this.deps.onPromotionFailed?.(frontmatter.name, promoted.error);
          }
        } catch (cause) {
          warning = `卡片任务已入队，但标记 evergreen 失败，请手动修改状态`;
          this.deps.onPromotionFailed?.(frontmatter.name, cause);
        }
      }

      return ok({
        taskId: enqueued.value,
        targetPath: snapshot.value.targetPath,
        ...(warning ? { warning } : {}),
      });
    } finally {
      this.cardStartsInFlight.delete(key);
    }
  }

  private buildCardsPayload(
    file: TFile,
    note: { frontmatter: CRFrontmatter; body: string },
    settings: PluginSettings,
  ): Result<CardsPayload> {
    const { frontmatter, body } = note;
    if (!frontmatter.cruid || !CR_TYPES.includes(frontmatter.type)) {
      return err("E101_INVALID_INPUT", "只能为合法的 Cognitive Razor 知识节点生成记忆卡片");
    }
    const target = computeCardsTargetPath(file.path, settings.cardsSourceRoot, settings.cardsTargetRoot);
    if (!target.ok) return target;
    const cleanBody = stripVerifyReport(body).trim();
    if (!cleanBody) {
      return err("E101_INVALID_INPUT", "当前笔记没有可生成卡片的正文");
    }
    return ok({
      sourcePath: file.path,
      targetPath: target.value,
      title: frontmatter.name,
      noteType: frontmatter.type,
      body: cleanBody,
    });
  }

  private async executeCardsTask(
    task: TaskRecord,
    context: TaskExecutionContext,
  ): Promise<Result<void>> {
    const settings = this.deps.settingsStore.getSettings();
    let payload = task.payload as CardsPayload | undefined;
    if (!payload) {
      // 队列文件不保存 payload，重启后按源笔记当前内容重建。
      const file = this.deps.notesStore.getFileByCruid(task.nodeId)
        ?? (task.filePath ? this.getTFileByPath(task.filePath) : null);
      if (!file) return err("E301_FILE_NOT_FOUND", `找不到源笔记: ${task.filePath ?? task.nodeId}`);
      const read = await this.deps.notesStore.readNote(file);
      if (!read.ok) return read;
      const restored = this.buildCardsPayload(file, read.value, settings);
      if (!restored.ok) return restored;
      payload = restored.value;
    }

    const resolved = payload.modelConfig
      ? ok(payload.modelConfig)
      : resolveCardsTaskConfig(settings, this.deps.llm);
    if (!resolved.ok) return resolved;

    const prompt = this.deps.promptBuilder.buildCards({
      title: payload.title,
      type: payload.noteType,
      body: payload.body,
    });
    if (!prompt.ok) return prompt;

    context.updateProgress("正在生成记忆卡片");
    let received = 0;
    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: "cards",
      attemptReason: task.attempt > 1 ? "manual-retry" : "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      webSearch: resolved.value.capabilities.nativeWebSearch ? { purpose: "cards" } : undefined,
      capabilities: resolved.value.capabilities,
      signal: context.signal,
      onProgress: (delta) => {
        received += delta.length;
        context.updateProgress(`生成卡片中 · 已接收 ${received} 字`);
      },
    });
    if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "卡片任务已取消，未写入目标文件");
    if (!response.ok) return response;

    const markdown = sanitizeModelOutput(response.value.content).trim();
    if (!markdown) {
      return err("E210_MODEL_OUTPUT_INVALID", "生成的卡片内容为空");
    }

    // 仅在完整返回后一次性追加；不去重、不加批次标题、不自动打开文件。
    const release = await context.acquireFileLock(payload.targetPath);
    try {
      const appended = await this.appendCardsToTarget(payload.targetPath, markdown);
      if (!appended.ok) return appended;
    } finally {
      release();
    }
    return ok(undefined);
  }

  private async appendCardsToTarget(targetPath: string, markdown: string): Promise<Result<void>> {
    const normalized = normalizePath(targetPath);
    try {
      await this.ensureParentFolders(normalized);
      const existing = this.deps.app.vault.getAbstractFileByPath(normalized);
      if (existing instanceof TFile) {
        await this.deps.app.vault.process(existing, (current) => {
          if (!current.trim()) return markdown;
          const sep = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
          return `${current}${sep}${markdown}`;
        });
      } else {
        await this.deps.app.vault.create(normalized, markdown);
      }
      return ok(undefined);
    } catch (cause) {
      return err("E303_STORAGE_ERROR", `写入卡片文件失败: ${normalized}`, cause);
    }
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const parts = filePath.split("/");
    parts.pop();
    if (parts.length === 0) return;
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.deps.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        try {
          await this.deps.app.vault.createFolder(current);
        } catch {
          // 并发创建目录时忽略已存在错误。
        }
      }
    }
  }

  private getTFileByPath(filePath: string): TFile | undefined {
    const found = this.deps.app.vault.getAbstractFileByPath(normalizePath(filePath));
    return found instanceof TFile ? found : undefined;
  }
}
