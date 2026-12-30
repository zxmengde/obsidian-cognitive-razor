import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, normalizePath } from "obsidian";
import type { App, CachedMetadata } from "obsidian";
import {
  DEFAULT_MODEL_CAPABILITIES,
  createDefaultSettings,
} from "../shared/types";
import type {
  CRFrontmatter,
  CRType,
  ChatRequest,
  ChatResponse,
  ConfirmedConcept,
  DuplicateMergeDraft,
  DuplicatePair,
  EmbedRequest,
  EmbedResponse,
  IDuplicateStore,
  ILlmClient,
  ILogger,
  INotesStore,
  ISettingsStore,
  IVectorStore,
  PluginSettings,
  ResolvedTaskConfig,
  Result,
  TaskType,
  VectorEntry,
  VectorStoreMeta,
} from "../shared/types";
import { VERIFY_END, VERIFY_START, err, ok, sha256Hex } from "../shared/utils";
import {
  CreateExpandWorkflow,
  DuplicateMergeEngine,
  MERGE_OPERATIONS_RELATIVE_PATH,
  QUEUE_STATE_RELATIVE_PATH,
  TaskQueue,
  VerifyCardsWorkflow,
  analyzeMergeReview,
  applyPositionedCitations,
  computeCardsTargetPath,
  resolveCardsTaskConfig,
} from "./index";
import { hasCompletedWriteStage } from "./create-expand";
import { ensureMergedHeading } from "./merge";
import type { PatchPort, PromptBuilderPort, RendererPort, SchemaValidatorPort } from "./index";
import { renderStructuredFields } from "../content/renderer";

// ============================================================================
// 测试夹具（内存 Vault + 可控 Mock 服务）
// ============================================================================

function makeLogger(): ILogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeSettingsStore(overrides: Partial<PluginSettings> = {}): ISettingsStore {
  let current: PluginSettings = {
    ...createDefaultSettings(),
    defaultProviderId: "openai",
    providers: {
      openai: {
        apiKey: "test-key",
        baseUrl: "https://api.example.com/v1",
        apiFormat: "openai-responses",
        embeddingApiFormat: "openai-embeddings",
        defaultChatModel: "gpt-test",
        defaultEmbedModel: "text-embed-test",
        enabled: true,
        capabilities: {
          ...DEFAULT_MODEL_CAPABILITIES,
          nativeWebSearch: true,
          responseContinuation: true,
        },
      },
    },
    ...overrides,
  };
  const listeners = new Set<(s: PluginSettings) => void>();
  return {
    getSettings: () => current,
    loadSettings: async () => ok(current),
    updateSettings: async (patch) => {
      current = { ...current, ...patch };
      for (const l of listeners) l(current);
      return ok(current);
    },
    replaceSettings: async (next) => {
      current = next;
      for (const l of listeners) l(current);
      return ok(current);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    exportPublicSettings: () => ({}),
  };
}

function parseSimpleFrontmatter(raw: string): { frontmatter: CRFrontmatter; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return null;
  const yamlText = match[1];
  const body = match[2];
  const fm: Record<string, unknown> = {
    aliases: [],
    tags: [],
    parents: [],
  };
  let activeListKey: string | null = null;
  for (const line of yamlText.split(/\r?\n/)) {
    const listMatch = /^\s+-\s+(.*)$/.exec(line);
    if (listMatch && activeListKey) {
      let val = listMatch[1].trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
        try {
          val = JSON.parse(val);
        } catch {
          val = val.slice(1, -1);
        }
      }
      (fm[activeListKey] as string[]).push(val);
      continue;
    }
    const kv = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
    if (!kv) {
      activeListKey = null;
      continue;
    }
    const key = kv[1];
    const rest = kv[2].trim();
    if (!rest) {
      activeListKey = key;
      fm[key] = [];
      continue;
    }
    activeListKey = null;
    if (rest === "[]") {
      fm[key] = [];
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      fm[key] = rest
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (rest.startsWith("\"") && rest.endsWith("\"")) {
      try {
        fm[key] = JSON.parse(rest);
      } catch {
        fm[key] = rest.slice(1, -1);
      }
    } else {
      fm[key] = rest;
    }
  }
  if (!fm.cruid || !fm.type) return null;
  return { frontmatter: fm as unknown as CRFrontmatter, body };
}

function serializeFrontmatter(fm: Record<string, unknown>, body: string): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) lines.push(`${k}: []`);
      else {
        lines.push(`${k}:`);
        for (const item of v) lines.push(`  - ${JSON.stringify(item)}`);
      }
    } else if (typeof v === "string") {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${k}: ${String(v)}`);
    }
  }
  lines.push("---", "");
  return `${lines.join("\n")}${body}`;
}

function createMemoryVault() {
  const contents = new Map<string, string>();
  const files = new Map<string, TFile>();
  const folders = new Set<string>();
  const caches = new Map<string, CachedMetadata>();
  const trashed: string[] = [];

  const getOrCreateFile = (rawPath: string): TFile => {
    const p = normalizePath(rawPath);
    let existing = files.get(p);
    if (!existing) {
      existing = new TFile();
      existing.path = p;
      existing.name = path.posix.basename(p);
      existing.extension = path.posix.extname(p).replace(/^\./, "");
      existing.basename = path.posix.basename(p, path.posix.extname(p));
      files.set(p, existing);
    }
    return existing;
  };

  const setFile = (rawPath: string, content: string, cache?: CachedMetadata): TFile => {
    const file = getOrCreateFile(rawPath);
    contents.set(file.path, content);
    if (cache) caches.set(file.path, cache);
    return file;
  };

  const app = {
    vault: {
      getAbstractFileByPath: (rawPath: string) => {
        const p = normalizePath(rawPath);
        if (files.has(p)) return files.get(p)!;
        if (folders.has(p)) return { path: p };
        return null;
      },
      getMarkdownFiles: () => [...files.values()].filter((f) => f.extension === "md"),
      read: async (file: TFile) => {
        const content = contents.get(file.path);
        if (content === undefined) throw new Error(`Missing file: ${file.path}`);
        return content;
      },
      cachedRead: async (file: TFile) => {
        const content = contents.get(file.path);
        if (content === undefined) throw new Error(`Missing file: ${file.path}`);
        return content;
      },
      create: async (rawPath: string, data: string) => setFile(rawPath, data),
      createFolder: async (rawPath: string) => {
        folders.add(normalizePath(rawPath));
      },
      process: async (file: TFile, fn: (data: string) => string) => {
        const cur = contents.get(file.path);
        if (cur === undefined) throw new Error(`Missing file: ${file.path}`);
        const next = fn(cur);
        contents.set(file.path, next);
        return next;
      },
      trash: async (file: TFile) => {
        trashed.push(file.path);
        contents.delete(file.path);
        files.delete(file.path);
        caches.delete(file.path);
      },
    },
    metadataCache: {
      getFileCache: (file: TFile) => caches.get(file.path) ?? null,
    },
  } as unknown as App;

  const notesStore: INotesStore = {
    start: () => undefined,
    dispose: () => undefined,
    getFileByCruid: (cruid: string) => {
      for (const [p, raw] of contents) {
        const parsed = parseSimpleFrontmatter(raw);
        if (parsed?.frontmatter.cruid === cruid) return files.get(p);
      }
      return undefined;
    },
    getCruidByPath: (rawPath: string) => {
      const raw = contents.get(normalizePath(rawPath));
      return raw ? parseSimpleFrontmatter(raw)?.frontmatter.cruid : undefined;
    },
    listKnowledgeFiles: (type?: CRType) => {
      const out: Array<{ cruid: string; file: TFile; frontmatter: CRFrontmatter }> = [];
      for (const [p, raw] of contents) {
        const parsed = parseSimpleFrontmatter(raw);
        if (!parsed) continue;
        if (type && parsed.frontmatter.type !== type) continue;
        const file = files.get(p);
        if (file) out.push({ cruid: parsed.frontmatter.cruid, file, frontmatter: parsed.frontmatter });
      }
      return out;
    },
    readFrontmatter: async (file: TFile) => {
      const raw = contents.get(file.path);
      if (raw === undefined) return err("E301_FILE_NOT_FOUND", `找不到: ${file.path}`);
      const parsed = parseSimpleFrontmatter(raw);
      return parsed ? ok(parsed.frontmatter) : err("E101_INVALID_INPUT", "无效 frontmatter");
    },
    readNote: async (file: TFile) => {
      const raw = contents.get(file.path);
      if (raw === undefined) return err("E301_FILE_NOT_FOUND", `找不到: ${file.path}`);
      const parsed = parseSimpleFrontmatter(raw);
      if (!parsed) return err("E101_INVALID_INPUT", "无效 frontmatter");
      return ok({ frontmatter: parsed.frontmatter, body: parsed.body, raw });
    },
    createSeedNote: async (concept: ConfirmedConcept, scheme) => {
      const name = concept.name.chinese && concept.name.english
        ? `${concept.name.chinese} (${concept.name.english})`
        : concept.name.chinese || concept.name.english;
      const targetPath = normalizePath(concept.targetPath ?? `${scheme[concept.type]}/${name}.md`);
      if (contents.has(targetPath)) {
        return err("E302_FILE_ALREADY_EXISTS", `文件已存在: ${targetPath}`);
      }
      const fm: CRFrontmatter = {
        cruid: `uid-${name.replace(/\s+/g, "-")}`,
        type: concept.type,
        name,
        status: "seed",
        created: "2026-01-01 00:00:00",
        updated: "2026-01-01 00:00:00",
        aliases: [],
        tags: [],
        parents: concept.parents,
      };
      const file = setFile(targetPath, serializeFrontmatter(fm as unknown as Record<string, unknown>, ""));
      return ok({ file, frontmatter: fm });
    },
    updateFrontmatter: async (file: TFile, updater) => {
      const raw = contents.get(file.path);
      if (raw === undefined) return err("E301_FILE_NOT_FOUND", `找不到: ${file.path}`);
      const parsed = parseSimpleFrontmatter(raw);
      if (!parsed) return err("E101_INVALID_INPUT", "无效 frontmatter");
      const fmObj = { ...(parsed.frontmatter as unknown as Record<string, unknown>) };
      updater(fmObj);
      contents.set(file.path, serializeFrontmatter(fmObj, parsed.body));
      return ok(undefined);
    },
    replaceIfUnchanged: async (rawPath: string, expectedRaw: string, nextRaw: string) => {
      const p = normalizePath(rawPath);
      const cur = contents.get(p);
      if (cur === undefined) return "missing";
      if (cur === nextRaw) return "updated";
      if (cur !== expectedRaw) return "conflict";
      contents.set(p, nextRaw);
      return "updated";
    },
    writeVerifiedReport: async (file: TFile, reportBlock: string) => {
      const raw = contents.get(file.path);
      if (raw === undefined) return err("E301_FILE_NOT_FOUND", `找不到: ${file.path}`);
      const parsed = parseSimpleFrontmatter(raw);
      if (!parsed) return err("E101_INVALID_INPUT", "无效 frontmatter");
      const startIdx = parsed.body.indexOf(VERIFY_START);
      const wrapped = `${VERIFY_START}\n${reportBlock}\n${VERIFY_END}`;
      let nextBody: string;
      if (startIdx >= 0) {
        const endIdx = parsed.body.indexOf(VERIFY_END, startIdx);
        nextBody = `${parsed.body.slice(0, startIdx)}${wrapped}${endIdx >= 0 ? parsed.body.slice(endIdx + VERIFY_END.length) : ""}`;
      } else {
        nextBody = `${parsed.body.trimEnd()}\n\n${wrapped}\n`;
      }
      const fmObj = { ...(parsed.frontmatter as unknown as Record<string, unknown>), status: "evergreen" };
      contents.set(file.path, serializeFrontmatter(fmObj, nextBody));
      return ok(undefined);
    },
    markEvergreen: async (file: TFile) => {
      const raw = contents.get(file.path);
      if (raw === undefined) return err("E301_FILE_NOT_FOUND", `找不到: ${file.path}`);
      const parsed = parseSimpleFrontmatter(raw);
      if (!parsed) return err("E101_INVALID_INPUT", "无效 frontmatter");
      const fmObj = { ...(parsed.frontmatter as unknown as Record<string, unknown>), status: "evergreen" };
      contents.set(file.path, serializeFrontmatter(fmObj, parsed.body));
      return ok(undefined);
    },
    trashFile: async (file: TFile) => {
      trashed.push(file.path);
      contents.delete(file.path);
      files.delete(file.path);
      caches.delete(file.path);
      return ok(undefined);
    },
    subscribeChange: () => () => undefined,
  };

  return { app, notesStore, contents, files, caches, trashed, setFile };
}

function createMemoryVectorStore(): IVectorStore & { vectors: Map<string, VectorEntry> } {
  const vectors = new Map<string, VectorEntry>();
  let meta: VectorStoreMeta | null = null;
  return {
    vectors,
    load: async () => ok(undefined),
    upsert: async (entry) => {
      vectors.set(entry.uid, entry);
      if (!meta) {
        meta = {
          version: "2.0.0",
          embeddingProfile: "openai:openai-embeddings:https://api.example.com/v1:default",
          embeddingModel: "text-embed-test",
          dimensions: entry.embedding.length,
          entries: [],
        };
      }
      meta.entries = [
        ...meta.entries.filter((e) => e.uid !== entry.uid),
        { uid: entry.uid, type: entry.type, sourceHash: entry.sourceHash, createdAt: Date.now(), updatedAt: Date.now() },
      ];
      return ok(undefined);
    },
    delete: async (uid) => {
      vectors.delete(uid);
      if (meta) meta.entries = meta.entries.filter((e) => e.uid !== uid);
      return ok(undefined);
    },
    search: async (type, embedding, threshold, excludeUid) => {
      const results: Array<{ uid: string; similarity: number }> = [];
      for (const [uid, entry] of vectors) {
        if (entry.type !== type || uid === excludeUid) continue;
        // 余弦相似度
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let i = 0; i < Math.min(entry.embedding.length, embedding.length); i++) {
          dot += entry.embedding[i] * embedding[i];
          na += entry.embedding[i] ** 2;
          nb += embedding[i] ** 2;
        }
        const sim = na && nb ? dot / Math.sqrt(na * nb) : 0;
        if (sim >= threshold) results.push({ uid, similarity: sim });
      }
      results.sort((a, b) => b.similarity - a.similarity);
      return ok(results);
    },
    getMeta: () => meta,
    getEntryCount: () => vectors.size,
    getSourceHash: (uid) => vectors.get(uid)?.sourceHash,
    reconfigure: async (profile, model, dimensions) => {
      vectors.clear();
      meta = {
        version: "2.0.0",
        embeddingProfile: profile,
        embeddingModel: model,
        dimensions: dimensions ?? 0,
        entries: [],
      };
      return ok(undefined);
    },
    reset: async () => {
      vectors.clear();
      meta = null;
      return ok(undefined);
    },
    dispose: () => undefined,
  };
}

function createMemoryDuplicateStore(initialPairs: DuplicatePair[] = []): IDuplicateStore & { pairs: DuplicatePair[] } {
  let pairs = [...initialPairs];
  const listeners = new Set<() => void>();
  return {
    get pairs() {
      return pairs;
    },
    load: async () => ok(undefined),
    getPendingPairs: () => pairs.filter((p) => p.status === "pending"),
    getPair: (pairId) => pairs.find((p) => p.id === pairId),
    refreshForNode: async () => ok(undefined),
    dismissPair: async (pairId) => {
      pairs = pairs.map((p) => (p.id === pairId ? { ...p, status: "dismissed" } : p));
      for (const l of listeners) l();
      return ok(undefined);
    },
    removePairsByNodeId: async (nodeId) => {
      const before = pairs.length;
      pairs = pairs.filter((p) => p.nodeIdA !== nodeId && p.nodeIdB !== nodeId);
      for (const l of listeners) l();
      return ok(before - pairs.length);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function createMockLlm(
  _settingsStore: ISettingsStore,
  handlers: {
    chat?: (req: ChatRequest) => Promise<Result<ChatResponse>>;
    embed?: (req: EmbedRequest) => Promise<Result<EmbedResponse>>;
  } = {},
): ILlmClient {
  return {
    chat: async (req) => {
      if (handlers.chat) return handlers.chat(req);
      return ok({ content: "{}" });
    },
    embed: async (req) => {
      if (handlers.embed) return handlers.embed(req);
      return ok({ embedding: [1, 0, 0] });
    },
    probe: async () => ({ chat: true, embedding: true }),
    resolveTaskConfig: (settings, taskType: TaskType): Result<ResolvedTaskConfig> => {
      const taskCfg = settings.taskModels[taskType];
      const providerId = taskCfg.providerId || settings.defaultProviderId;
      const provider = settings.providers[providerId];
      if (!provider || !provider.enabled || provider.apiFormat === "disabled") {
        return err("E102_CONFIG_ERROR", `未配置可用服务: ${taskType}`);
      }
      const model = taskCfg.model || (taskType === "index" ? provider.defaultEmbedModel : provider.defaultChatModel);
      if (!model) return err("E102_CONFIG_ERROR", `未配置模型: ${taskType}`);
      return ok({
        providerId,
        model,
        provider: { ...provider },
        capabilities: {
          ...DEFAULT_MODEL_CAPABILITIES,
          ...(provider.capabilities ?? {}),
          ...(taskCfg.capabilities ?? {}),
        },
      });
    },
    dispose: () => undefined,
  };
}

function createMockPorts() {
  const promptBuilder: PromptBuilderPort = {
    buildDefine: (raw) => ok(`define:${raw}`),
    buildTag: ({ name }) => ok(`tag:${name}`),
    buildWriteStage: (stage, ctx) => ok(`write:${stage.id}:${ctx.concept.name.chinese || ctx.concept.name.english}`),
    buildVerify: ({ title }) => ok(`verify:${title}`),
    buildVerifyFix: ({ body }) => ok(`verify-fix:${body.slice(0, 20)}`),
    buildRevise: ({ instruction }) => ok(`revise:${instruction}`),
    buildCards: ({ title }) => ok(`cards:${title}`),
    buildMerge: ({ type, sectionOrder }) => ok(`merge:${type}:${sectionOrder.join(",")}`),
  };
  const schemaValidator: SchemaValidatorPort = {
    getSchema: () => undefined,
    validate: <T>(_: string, rawJson: string): Result<T> => {
      try {
        return ok(JSON.parse(rawJson) as T);
      } catch {
        return err("E210_MODEL_OUTPUT_INVALID", "JSON 解析失败");
      }
    },
  };
  const renderer: RendererPort = {
    renderStageFields: (_type, stageId, data) => `## ${stageId}\n${String(data.text ?? "")}`,
    mergeStageBody: (existing, _type, _stageId, rendered) =>
      existing.trim() ? `${existing.trim()}\n\n${rendered}` : rendered,
    stripForEmbedding: (raw) => raw.replace(/^---[\s\S]*?---\s*/, "").trim(),
  };
  const patchPort: PatchPort = {
    anchorPatches: (_raw, patches) =>
      patches.map((p) => ({ patch: p, applicable: true, selected: true })),
    applyPatches: (current, expected, patches) => {
      if (current !== expected) return err("E320_TASK_CONFLICT", "文件已修改");
      let next = current;
      let count = 0;
      for (const item of patches) {
        if (!item.selected || !item.applicable) continue;
        if (next.includes(item.patch.original)) {
          next = next.replace(item.patch.original, item.patch.replacement);
          count += 1;
        }
      }
      return ok({ nextContent: next, appliedCount: count, resolvedIssueLines: [] });
    },
  };
  return { promptBuilder, schemaValidator, renderer, patchPort };
}

// ============================================================================
// 测试主体
// ============================================================================

describe("TaskQueue", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-workflows-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("loads v1 queue-state.json and converts running tasks to interrupted", async () => {
    const stateFile = path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(stateFile), { recursive: true });
    const v1State = {
      version: "1.0.0",
      paused: true,
      nextQueueOrder: 5,
      tasks: [
        {
          id: "old-running",
          workflowId: "wf-1",
          nodeId: "node-1",
          stageId: "core",
          state: "running",
          queueOrder: 2,
          noteTitle: "测试节点",
          filePath: "C-知识库/4-实体/测试节点.md",
          conceptType: "entity",
          createdAt: 100,
          updatedAt: 200,
          startedAt: 150,
          attempt: 1,
        },
        {
          id: "old-done",
          workflowId: "wf-2",
          nodeId: "node-2",
          stageId: "tag",
          state: "completed",
          queueOrder: 1,
          createdAt: 50,
          updatedAt: 80,
          finishedAt: 80,
          attempt: 1,
        },
      ],
    };
    await writeFile(stateFile, JSON.stringify(v1State), "utf8");

    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
    });
    const init = await queue.initialize();
    expect(init.ok).toBe(true);

    const runningTask = queue.getTask("old-running");
    expect(runningTask?.state).toBe("interrupted");
    expect(runningTask?.error?.kind).toBe("uncertain");
    expect(queue.getSnapshot().paused).toBe(true);

    // 必须显式确认才能重试 uncertain/interrupted 任务
    const denied = await queue.retry("old-running");
    expect(denied.ok).toBe(false);
    const allowed = await queue.retry("old-running", { confirmUncertain: true });
    expect(allowed.ok).toBe(true);
    expect(queue.getTask("old-running")?.state).toBe("pending");
    await queue.dispose();
  });

  it("quarantines corrupt queue-state.json without overwriting it", async () => {
    const stateFile = path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, "{ broken json", "utf8");

    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
    });
    const init = await queue.initialize();
    expect(init.ok).toBe(false);
    expect(queue.getQuarantineReason()).toBe("invalid-json");

    // 拒绝写入新任务，保护原文件不被覆盖
    const enq = await queue.enqueue({ nodeId: "n1", stageId: "tag" });
    expect(enq.ok).toBe(false);
    expect(await readFile(stateFile, "utf8")).toBe("{ broken json");
    await queue.dispose();
  });

  it("trims payload and progressText after completion, keeps payload on failed retry", async () => {
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
      progressThrottleMs: 10,
    });
    let failAttempts = 0;
    queue.registerExecutor("tag", async (task, ctx) => {
      ctx.updateProgress("streaming...");
      if (task.nodeId === "fail-once") {
        failAttempts += 1;
        if (failAttempts === 1) return err("E204_PROVIDER_ERROR", "临时错误");
      }
      return ok(undefined);
    });

    const idOk = await queue.enqueue({
      nodeId: "ok-node",
      stageId: "tag",
      payload: { secret: "huge-text" },
    });
    expect(idOk.ok).toBe(true);
    await queue.drain();
    const completed = queue.getTask(idOk.ok ? idOk.value : "");
    expect(completed?.state).toBe("completed");
    expect(completed?.payload).toBeUndefined();
    expect(completed?.progressText).toBeUndefined();

    const idFail = await queue.enqueue({
      nodeId: "fail-once",
      stageId: "tag",
      payload: { keep: "for-retry" },
    });
    expect(idFail.ok).toBe(true);
    await queue.drain();
    expect(queue.getTask(idFail.ok ? idFail.value : "")?.state).toBe("failed");

    const retriedAll = await queue.retryAllFailed();
    expect(retriedAll.ok).toBe(true);
    expect(retriedAll.ok ? retriedAll.value : 0).toBe(1);
    await queue.drain();
    expect(queue.getTask(idFail.ok ? idFail.value : "")?.state).toBe("completed");
    await queue.dispose();
  });

  it("allows side task to run in parallel with primary write even when concurrency is 1", async () => {
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 1 }),
      logger: makeLogger(),
    });
    let bothActive = false;
    let writeRunning = false;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });

    queue.registerExecutor("core", async () => {
      writeRunning = true;
      await writeGate;
      writeRunning = false;
      return ok(undefined);
    });
    queue.registerExecutor("cards", async () => {
      if (writeRunning) bothActive = true;
      releaseWrite();
      return ok(undefined);
    });

    await queue.enqueue({ nodeId: "a", stageId: "core", filePath: "A.md" });
    await queue.enqueue({ nodeId: "b", stageId: "cards", filePath: "B.md" });
    await queue.drain();

    expect(bothActive).toBe(true);
    await queue.dispose();
  });

  it("supports pause, resume, and cancel clearing transient payload", async () => {
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
    });
    const ran: string[] = [];
    queue.registerExecutor("tag", async (task) => {
      ran.push(task.nodeId);
      return ok(undefined);
    });

    await queue.pause();
    const res = await queue.enqueue({ nodeId: "paused-1", stageId: "tag", payload: { x: 1 } });
    expect(res.ok).toBe(true);
    expect(ran).toEqual([]);

    const cancelled = await queue.cancel(res.ok ? res.value : "");
    expect(cancelled.ok).toBe(true);
    expect(queue.getTask(res.ok ? res.value : "")?.state).toBe("cancelled");
    expect(queue.getTask(res.ok ? res.value : "")?.payload).toBeUndefined();

    await queue.enqueue({ nodeId: "after-resume", stageId: "tag" });
    await queue.resume();
    await queue.drain();
    expect(ran).toEqual(["after-resume"]);
    await queue.dispose();
  });

  it.each([1, 2])("cools only the affected stage at concurrency %i and clears timers on dispose", async (concurrency) => {
    vi.useFakeTimers();
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency }),
      logger: makeLogger(),
    });
    const started: string[] = [];
    queue.registerExecutor("verify", async (task) => {
      started.push(task.stageId);
      return err("E202_RATE_LIMITED", "限流", { retryAfterMs: 30_000 });
    });
    queue.registerExecutor("tag", async (task) => {
      started.push(task.stageId);
      return ok(undefined);
    });

    await queue.enqueue({ nodeId: "verify-node", stageId: "verify" });
    await queue.drain();
    await queue.enqueue({ nodeId: "verify-next", stageId: "verify" });
    await queue.enqueue({ nodeId: "tag-node", stageId: "tag" });
    await queue.enqueue({ nodeId: "verify-last", stageId: "verify" });
    await queue.drain();

    vi.advanceTimersByTime(29_999);
    expect(started).toEqual(["verify", "tag"]);
    expect(queue.getSnapshot().tasks.find((task) => task.stageId === "tag")?.state).toBe("completed");
    vi.advanceTimersByTime(1);
    await queue.drain();
    expect(started).toEqual(["verify", "tag", "verify"]);
    expect(vi.getTimerCount()).toBe(1);
    await queue.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(started).toHaveLength(3);
  });

  it("pauses only the limited stage after three consecutive failures, lets other stages run, and resets on resume", async () => {
    vi.useFakeTimers();
    const onRateLimitPause = vi.fn();
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 1 }),
      logger: makeLogger(),
      onRateLimitPause,
    });
    queue.registerExecutor("verify", async () => err("E202_RATE_LIMITED", "限流"));
    queue.registerExecutor("tag", async () => ok(undefined));

    await queue.pause();
    for (let n = 1; n <= 34; n++) {
      await queue.enqueue({ nodeId: `verify-${n}`, stageId: "verify" });
    }
    await queue.resume();

    await queue.drain();
    expect(queue.getSnapshot().tasks.filter((task) => task.state === "failed")).toHaveLength(1);
    expect(queue.getSnapshot().paused).toBe(false);
    expect(queue.getSnapshot().pausedStages).toEqual([]);

    vi.advanceTimersByTime(15_000);
    await queue.drain();
    vi.advanceTimersByTime(29_999);
    expect(queue.getSnapshot().tasks.filter((task) => task.state === "failed")).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await queue.drain();

    expect(queue.getSnapshot().paused).toBe(false);
    expect(queue.getSnapshot().pausedStages).toEqual(["verify"]);
    expect(onRateLimitPause).toHaveBeenCalledWith("verify", 3);
    expect(queue.getSnapshot().tasks.filter((task) => task.state === "failed")).toHaveLength(3);
    expect(queue.getSnapshot().tasks.filter((task) => task.stageId === "verify" && task.state === "pending")).toHaveLength(31);
    expect(JSON.parse(await readFile(path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH), "utf8"))).toMatchObject({
      paused: false,
      pausedStages: ["verify"],
    });
    expect(vi.getTimerCount()).toBe(0);

    // 其他阶段（如 tag）在 verify 限流暂停期间应立即执行完成。
    await queue.enqueue({ nodeId: "tag-1", stageId: "tag" });
    await queue.enqueue({ nodeId: "tag-2", stageId: "tag" });
    await queue.drain();
    expect(queue.getSnapshot().tasks.filter((task) => task.stageId === "tag" && task.state === "completed")).toHaveLength(2);
    expect(queue.getSnapshot().pausedStages).toEqual(["verify"]);

    await queue.resume();
    expect(queue.getSnapshot().pausedStages).toEqual([]);
    await queue.drain();
    expect(queue.getSnapshot().tasks.filter((task) => task.state === "failed")).toHaveLength(4);
    vi.advanceTimersByTime(15_000);
    await queue.drain();
    expect(queue.getSnapshot().tasks.filter((task) => task.state === "failed")).toHaveLength(5);
    expect(queue.getSnapshot().paused).toBe(false);
    expect(queue.getSnapshot().pausedStages).toEqual([]);
    expect(onRateLimitPause).toHaveBeenCalledTimes(1);
    await queue.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("persists pausedStages across reload and supports selective resumeStage", async () => {
    const queue1 = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 2 }),
      logger: makeLogger(),
    });
    await queue1.pauseStage("core");
    await queue1.pauseStage("tag");
    await queue1.enqueue({ nodeId: "core-1", stageId: "core" });
    await queue1.enqueue({ nodeId: "tag-1", stageId: "tag" });
    await queue1.enqueue({ nodeId: "verify-1", stageId: "verify" });
    await queue1.dispose();

    const persisted = JSON.parse(await readFile(path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH), "utf8"));
    expect(persisted).toMatchObject({ paused: false, pausedStages: ["tag", "core"] });

    const ran: string[] = [];
    const queue2 = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 2 }),
      logger: makeLogger(),
    });
    queue2.registerExecutor("core", async () => {
      ran.push("core");
      return ok(undefined);
    });
    queue2.registerExecutor("tag", async () => {
      ran.push("tag");
      return ok(undefined);
    });
    queue2.registerExecutor("verify", async () => {
      ran.push("verify");
      return ok(undefined);
    });
    await queue2.initialize();
    await queue2.drain();

    expect(queue2.getSnapshot().pausedStages).toEqual(["tag", "core"]);
    expect(ran).toEqual(["verify"]);

    await queue2.resumeStage("core");
    await queue2.drain();
    expect(ran).toEqual(["verify", "core"]);
    expect(queue2.getSnapshot().pausedStages).toEqual(["tag"]);
    expect(queue2.getSnapshot().tasks.find((t) => t.stageId === "tag")?.state).toBe("pending");
    await queue2.dispose();
  });

  it("preserves stage cooldowns on resume when preserveCooldowns is true", async () => {
    vi.useFakeTimers();
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 2 }),
      logger: makeLogger(),
    });
    const ran: string[] = [];
    queue.registerExecutor("core", async () => {
      ran.push("core");
      return ok(undefined);
    });
    queue.registerExecutor("verify", async () => {
      ran.push("verify");
      return ok(undefined);
    });

    await queue.pause();
    await queue.enqueue({ nodeId: "core-1", stageId: "core" });
    await queue.enqueue({ nodeId: "verify-1", stageId: "verify" });
    queue.cooldownStage("core", Date.now() + 60_000);
    await queue.resume({ preserveCooldowns: true });
    await queue.drain();

    expect(ran).toEqual(["verify"]);
    expect(queue.getSnapshot().tasks.find((t) => t.stageId === "core")?.state).toBe("pending");

    vi.advanceTimersByTime(59_999);
    await queue.drain();
    expect(ran).toEqual(["verify"]);

    vi.advanceTimersByTime(1);
    await queue.drain();
    expect(ran).toEqual(["verify", "core"]);
    await queue.dispose();
  });

  it("never arms cooldown or pauses stage when an in-flight task settles with 429 during dispose", async () => {
    vi.useFakeTimers();
    const onRateLimitPause = vi.fn();
    const queue = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore({ concurrency: 1 }),
      logger: makeLogger(),
      onRateLimitPause,
    });
    queue.registerExecutor("verify", async (_task, { signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      return err("E202_RATE_LIMITED", "限流");
    });
    await queue.enqueue({ nodeId: "v-1", stageId: "verify" });
    await queue.enqueue({ nodeId: "v-2", stageId: "verify" });
    await queue.dispose();

    expect(vi.getTimerCount()).toBe(0);
    expect(queue.getSnapshot().pausedStages).toEqual([]);
    expect(onRateLimitPause).not.toHaveBeenCalled();
  });

  it("updates filePath and noteTitle for pending tasks and persists across reload", async () => {
    const queue1 = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
    });
    await queue1.pause();
    await queue1.enqueue({ nodeId: "n-rename", stageId: "core", filePath: "C-知识库/5-机制/旧名.md", noteTitle: "旧名" });
    await queue1.enqueue({ nodeId: "n-rename", stageId: "tag", filePath: "C-知识库/5-机制/旧名.md", noteTitle: "旧名" });
    const res = await queue1.updateFileLocation("n-rename", "C-知识库/5-机制/旧名 (Old Name).md", "旧名 (Old Name)");
    expect(res).toEqual({ ok: true, value: 2 });
    await queue1.dispose();

    const queue2 = new TaskQueue({
      pluginDir: tmpDir,
      settingsStore: makeSettingsStore(),
      logger: makeLogger(),
    });
    await queue2.initialize();
    const tasks = queue2.getSnapshot().tasks.filter((t) => t.nodeId === "n-rename");
    expect(tasks).toHaveLength(2);
    expect(tasks.every((t) => t.filePath === "C-知识库/5-机制/旧名 (Old Name).md" && t.noteTitle === "旧名 (Old Name)")).toBe(true);
    await queue2.dispose();
  });

  it("resets on same-stage success and limits the cooldown to one minute", async () => {
    vi.useFakeTimers();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore: makeSettingsStore({ concurrency: 1 }), logger: makeLogger() });
    const started: string[] = [];
    queue.registerExecutor("verify", async ({ nodeId }) => {
      started.push(nodeId);
      if (nodeId === "success") return ok(undefined);
      return err("E202_RATE_LIMITED", "限流", { retryAfterMs: nodeId === "first" ? 120_000 : 0 });
    });
    await queue.pause();
    for (const nodeId of ["first", "success", "second", "third", "fourth"]) {
      await queue.enqueue({ nodeId, stageId: "verify" });
    }
    await queue.resume();
    await queue.drain();
    vi.advanceTimersByTime(59_999);
    expect(started).toEqual(["first"]);
    vi.advanceTimersByTime(1);
    await queue.drain();
    expect(started).toEqual(["first", "success", "second"]);
    vi.advanceTimersByTime(15_000);
    await queue.drain();
    expect(started).toEqual(["first", "success", "second", "third"]);
    expect(queue.getSnapshot().paused).toBe(false);
    await queue.dispose();
  });

  it("does not pause unrelated work when the last limited task has no same-stage successor", async () => {
    const onRateLimitPause = vi.fn();
    const queue = new TaskQueue({
      pluginDir: tmpDir, settingsStore: makeSettingsStore({ concurrency: 3 }), logger: makeLogger(), onRateLimitPause,
    });
    await queue.pause();
    queue.setExecutor(async (task) => task.stageId === "verify" ? err("E202_RATE_LIMITED", "限流") : ok(undefined));
    for (const nodeId of ["one", "two", "three"]) {
      await queue.enqueue({ nodeId, stageId: "verify" });
    }
    await queue.enqueue({ nodeId: "unrelated", stageId: "tag" });
    await queue.resume();
    await queue.drain();
    expect(onRateLimitPause).not.toHaveBeenCalled();
    expect(queue.getSnapshot().tasks.at(-1)?.state).toBe("completed");
    await queue.dispose();
  });
});

describe("CreateExpandWorkflow", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-create-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("runs seed -> sequential write stages -> draft + parallel tag & index + auto-verify", async () => {
    const settingsStore = makeSettingsStore({ enableAutoVerify: true, enableSemanticIndexing: true });
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    const duplicateStore = createMemoryDuplicateStore();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();
    const autoVerifyCalls: string[] = [];
    const callOrder: string[] = [];

    const llm = createMockLlm(settingsStore, {
      chat: async (req) => {
        callOrder.push(req.requestLabel ?? "");
        if (req.requestLabel === "tag") {
          return ok({ content: JSON.stringify({ aliases: ["测试别名"], tags: ["test/tag"] }) });
        }
        return ok({ content: JSON.stringify({ text: `content-for-${req.requestLabel}` }), responseId: `resp-${req.requestLabel}` });
      },
      embed: async () => {
        callOrder.push("embed");
        return ok({ embedding: [0.5, 0.5, 0] });
      },
    });

    const workflow = new CreateExpandWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
      onAutoVerify: async (file) => {
        autoVerifyCalls.push(file.path);
        return ok("verify-task-id");
      },
    });

    const created = await workflow.confirmCreate({
      type: "entity",
      name: { chinese: "熵", english: "Entropy" },
      coreDefinition: "状态不确定性的度量",
      source: "define",
      parents: [],
    });
    expect(created.ok).toBe(true);
    await queue.drain();

    const filePath = created.ok ? created.value.file.path : "";
    const note = await vault.notesStore.readNote(created.ok ? created.value.file : new TFile());
    expect(note.ok).toBe(true);
    if (note.ok) {
      expect(note.value.frontmatter.status).toBe("draft");
      expect(note.value.frontmatter.aliases).toContain("测试别名");
      expect(note.value.frontmatter.tags).toContain("test/tag");
      expect(note.value.body).toContain("## core");
      expect(note.value.body).toContain("## synthesis");
    }
    expect(callOrder).toContain("entity:core");
    expect(callOrder).toContain("entity:synthesis");
    expect(callOrder).toContain("tag");
    expect(callOrder).toContain("embed");
    expect(autoVerifyCalls).toEqual([filePath]);
    expect(vectorStore.getEntryCount()).toBe(1);

    // 复用未变更内容的向量（不再调用 embed）
    const embedCountBefore = callOrder.filter((c) => c === "embed").length;
    const reindexAgain = await workflow.reindexNote(filePath);
    expect(reindexAgain.ok).toBe(true);
    if (reindexAgain.ok) expect(reindexAgain.value.reused).toBe(true);
    expect(callOrder.filter((c) => c === "embed").length).toBe(embedCountBefore);

    await queue.dispose();
  });

  it("parses hierarchical expand candidates and marks existing notes", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    const duplicateStore = createMemoryDuplicateStore();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    const domainFile = vault.setFile(
      "C-知识库/1-领域/热力学.md",
      `---\ncruid: "d1"\ntype: domain\nname: "热力学"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n## 下属领域\n- [[统计力学]]：从微观出发\n- [[经典热力学]]：宏观现象\n`,
    );
    vault.setFile("C-知识库/1-领域/统计力学.md", `---\ncruid: "d2"\ntype: domain\nname: "统计力学"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n`);

    const workflow = new CreateExpandWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm: createMockLlm(settingsStore),
      queue,
      ...ports,
      logger: makeLogger(),
    });

    const candidates = await workflow.buildExpandCandidates(domainFile);
    expect(candidates.ok).toBe(true);
    if (candidates.ok) {
      expect(candidates.value).toHaveLength(2);
      expect(candidates.value[0].exists).toBe(true);
      expect(candidates.value[1].exists).toBe(false);
    }

    // confirmExpand 单项失败不阻塞后续项，并返回逐项结果
    const batchResults = await workflow.confirmExpand([
      { name: { chinese: "统计力学", english: "" }, type: "domain", coreDefinition: "已存在", source: "hierarchical-expand", parents: ["[[热力学]]"], exists: true },
      { name: { chinese: "非平衡热力学", english: "" }, type: "domain", coreDefinition: "新增", source: "hierarchical-expand", parents: ["[[热力学]]"], exists: false },
    ]);
    expect(batchResults).toHaveLength(2);
    expect(batchResults[0].result.ok).toBe(false);
    expect(batchResults[1].result.ok).toBe(true);
    await queue.drain();
    await queue.dispose();
  });

  it("serializes concurrent reindexNote calls without conflict", async () => {
    const settingsStore = makeSettingsStore({ enableSemanticIndexing: true });
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    const duplicateStore = createMemoryDuplicateStore();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    let inFlight = 0;
    let maxInFlight = 0;
    const llm = createMockLlm(settingsStore, {
      embed: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return ok({ embedding: [1, 0, 0] });
      },
    });

    const f1 = vault.setFile("C-知识库/4-实体/A.md", `---\ncruid: "a1"\ntype: entity\nname: "A"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n内容A`);
    const f2 = vault.setFile("C-知识库/4-实体/B.md", `---\ncruid: "b1"\ntype: entity\nname: "B"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n内容B`);

    const workflow = new CreateExpandWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
    });

    const [r1, r2] = await Promise.all([workflow.reindexNote(f1.path), workflow.reindexNote(f2.path)]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(maxInFlight).toBe(1);
    await queue.dispose();
  });
});

describe("VerifyCardsWorkflow", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-cards-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("flips note to evergreen immediately on cards enqueue and appends to existing -decks.md", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    let releaseLlm!: () => void;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    const llm = createMockLlm(settingsStore, {
      chat: async () => {
        await llmGate;
        return ok({ content: "Q: 新卡片\nA: 新答案" });
      },
    });

    const sourceFile = vault.setFile(
      "C-知识库/4-实体/测试概念.md",
      `---\ncruid: "u1"\ntype: entity\nname: "测试概念"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n正文内容\n\n${VERIFY_START}\n## 事实核查报告\nold\n${VERIFY_END}\n`,
    );
    vault.setFile("D-习题库/4-实体/测试概念-decks.md", "Q: 手工旧卡\nA: 手工保留");

    const svc = new VerifyCardsWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
    });

    const started = await svc.startCards(sourceFile);
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.value.targetPath).toBe("D-习题库/4-实体/测试概念-decks.md");

    // 关键约束：LLM 尚未结束时，源笔记状态已立即变为 evergreen
    const midRead = await vault.notesStore.readFrontmatter(sourceFile);
    expect(midRead.ok && midRead.value.status).toBe("evergreen");

    releaseLlm();
    await queue.drain();

    const deckContent = vault.contents.get("D-习题库/4-实体/测试概念-decks.md") ?? "";
    expect(deckContent).toContain("Q: 手工旧卡");
    expect(deckContent).toContain("Q: 新卡片");
    await queue.dispose();
  });

  it("does not change note status when cards enqueue fails, and inherits only global default model", async () => {
    const settingsStore = makeSettingsStore({
      taskModels: {
        ...createDefaultSettings().taskModels,
        write: { providerId: "other-provider", model: "write-special" },
        cards: { providerId: "", model: "" },
      },
    });
    const resolvedCards = resolveCardsTaskConfig(settingsStore.getSettings(), createMockLlm(settingsStore));
    expect(resolvedCards.ok).toBe(true);
    if (resolvedCards.ok) {
      expect(resolvedCards.value.providerId).toBe("openai");
      expect(resolvedCards.value.model).toBe("gpt-test");
    }

    const vault = createMemoryVault();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();
    // 模拟入队失败（隔离队列）
    const stateFile = path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, "{bad", "utf8");
    await queue.initialize();

    const sourceFile = vault.setFile(
      "C-知识库/4-实体/未入队.md",
      `---\ncruid: "u2"\ntype: entity\nname: "未入队"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n正文\n`,
    );

    const svc = new VerifyCardsWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      llm: createMockLlm(settingsStore),
      queue,
      ...ports,
      logger: makeLogger(),
    });

    const failed = await svc.startCards(sourceFile);
    expect(failed.ok).toBe(false);
    const fm = await vault.notesStore.readFrontmatter(sourceFile);
    expect(fm.ok && fm.value.status).toBe("draft");
    await queue.dispose();
  });

  it("maps the model's one-based positions back to the unchecked issues in the full report", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const llm = createMockLlm(settingsStore, {
      chat: async () => ok({
        content: JSON.stringify({
          patches: [
            { issueIndex: 1, original: "旧句", replacement: "新句", reason: "修正" },
          ],
        }),
      }),
    });
    const file = vault.setFile(
      "C-知识库/核查.md",
      '---\ncruid: "u3"\ntype: entity\nname: "核查"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n旧句\n',
    );
    const svc = new VerifyCardsWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      llm,
      queue,
      ...createMockPorts(),
      logger: makeLogger(),
    });
    const result = await svc.generateVerifyFixPatches(file, [
      { index: 3, line: 10, title: "措辞", rawBlock: "旧句", checked: false },
    ]);
    expect(result).toMatchObject({ ok: true, value: [{ patch: { issueIndex: 3 } }] });
    await queue.dispose();
  });

  it("forces webSearch and responseContinuation off for revise patches and formats positioned citations", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();
    let capturedReq: ChatRequest | undefined;
    const llm = createMockLlm(settingsStore, {
      chat: async (req) => {
        capturedReq = req;
        return ok({ content: JSON.stringify({ patches: [{ original: "旧句", replacement: "新句", reason: "修正" }] }) });
      },
    });
    const noteFile = vault.setFile(
      "C-知识库/4-实体/修订.md",
      `---\ncruid: "u3"\ntype: entity\nname: "修订"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n这里是旧句。\n`,
    );
    const svc = new VerifyCardsWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
    });

    const patches = await svc.generateRevisePatches(noteFile, "把旧句改为新句");
    expect(patches.ok).toBe(true);
    expect(capturedReq?.capabilities?.nativeWebSearch).toBe(false);
    expect(capturedReq?.capabilities?.responseContinuation).toBe(false);

    const cited = applyPositionedCitations("核心结论。", [
      { url: "https://example.com/a", title: "A", endIndex: 4 },
      { url: "https://example.com/b", title: "B" },
    ]);
    expect(cited).toContain("[A](https://example.com/a)");
    expect(cited).not.toContain("参考来源");
    expect(cited).not.toContain("https://example.com/b");
    expect(computeCardsTargetPath("C-知识库/1-领域/A.md", "C-知识库", "D-习题库")).toEqual(
      ok("D-习题库/1-领域/A-decks.md"),
    );
    await queue.dispose();
  });
});

describe("DuplicateMergeEngine", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-merge-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("analyzes merge review coverage for lines, formulas, urls, wikilinks, and numbers", () => {
    const canonical = "牛顿第二定律表述为 $F = ma$，参见 [[动力学]] 和 https://example.com/newton，实验精度 99.5%。";
    const redundant = "此处补充一条在合并稿中完全缺失的独立说明文字，长度足够触发二元组覆盖率检查。";
    const merged = "牛顿第二定律表述为 $F = ma$，参见 [[动力学]]。";

    const report = analyzeMergeReview(canonical, redundant, merged);
    expect(report.redundant.missingLines).toBeGreaterThanOrEqual(1);
    expect(report.allMissingFacts).toContain("https://example.com/newton");
    expect(report.allMissingFacts).toContain("99.5%");
    expect(report.allMissingFacts).not.toContain("$F = ma$");
  });

  it("rejects confirmMerge with E321_MERGE_CONTENT_CHANGED when source changed after draft", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    const duplicateStore = createMemoryDuplicateStore([
      { id: "pair-1", nodeIdA: "c1", nodeIdB: "r1", type: "entity", similarity: 0.9, status: "pending" },
    ]);
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    const canonicalRaw = `---\ncruid: "c1"\ntype: entity\nname: "主概念"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n主内容`;
    const redundantRaw = `---\ncruid: "r1"\ntype: entity\nname: "旧概念"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n旧内容`;
    const cFile = vault.setFile("C-知识库/4-实体/主概念.md", canonicalRaw);
    vault.setFile("C-知识库/4-实体/旧概念.md", redundantRaw);

    const engine = new DuplicateMergeEngine({
      pluginDir: tmpDir,
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm: createMockLlm(settingsStore),
      queue,
      ...ports,
      logger: makeLogger(),
      canReindex: () => ok(undefined),
      reindexNote: async () => ok({ indexed: true }),
    });

    const draft: DuplicateMergeDraft = {
      pairId: "pair-1",
      canonicalNodeId: "c1",
      redundantNodeId: "r1",
      canonicalContentHash: sha256Hex(canonicalRaw),
      redundantContentHash: sha256Hex(redundantRaw),
      body: "合并正文",
      name: "主概念",
      aliases: [],
      tags: [],
      parents: [],
      sourceUids: ["r1"],
      conflicts: [],
    };

    // 草稿生成后外部修改主笔记
    vault.contents.set(cFile.path, `${canonicalRaw}\n外部追加`);
    const result = await engine.confirmMerge(draft);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("E321_MERGE_CONTENT_CHANGED");
    await queue.dispose();
  });

  it("rewrites fresh backlinks, renames old labels while preserving custom labels, and reindexes in background", async () => {
    const settingsStore = makeSettingsStore({ enableSemanticIndexing: true });
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    await vectorStore.upsert({ uid: "r1", type: "entity", embedding: [1, 0, 0], sourceHash: "h1" });
    const duplicateStore = createMemoryDuplicateStore([
      { id: "pair-2", nodeIdA: "c1", nodeIdB: "r1", type: "entity", similarity: 0.92, status: "pending" },
    ]);
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    const canonicalRaw = `---\ncruid: "c1"\ntype: entity\nname: "新名称"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n主内容`;
    const redundantRaw = `---\ncruid: "r1"\ntype: entity\nname: "旧概念"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n旧内容`;
    vault.setFile("C-知识库/4-实体/新名称.md", canonicalRaw);
    vault.setFile("C-知识库/4-实体/旧概念.md", redundantRaw);

    const refBody = "参照 [[旧概念|旧概念]] 与 [[旧概念|自定义说明]]。";
    const refHeader = `---\ncruid: "ref1"\ntype: entity\nname: "引用者"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents:\n  - "[[旧概念]]"\n---\n\n`;
    const refRaw = `${refHeader}${refBody}`;
    const link1 = "[[旧概念|旧概念]]";
    const link2 = "[[旧概念|自定义说明]]";
    const off1 = refHeader.length + refBody.indexOf(link1);
    const off2 = refHeader.length + refBody.indexOf(link2);

    vault.setFile("C-知识库/4-实体/引用者.md", refRaw, {
      links: [
        { original: link1, link: "旧概念", displayText: "旧概念", position: { start: { line: 0, col: 0, offset: off1 }, end: { line: 0, col: 0, offset: off1 + link1.length } } },
        { original: link2, link: "旧概念", displayText: "自定义说明", position: { start: { line: 0, col: 0, offset: off2 }, end: { line: 0, col: 0, offset: off2 + link2.length } } },
      ],
      frontmatter: { parents: ["[[旧概念]]"] },
    } as unknown as CachedMetadata);

    let reindexStarted = false;
    let releaseReindex!: () => void;
    const reindexGate = new Promise<void>((resolve) => {
      releaseReindex = resolve;
    });

    const engine = new DuplicateMergeEngine({
      pluginDir: tmpDir,
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm: createMockLlm(settingsStore),
      queue,
      ...ports,
      logger: makeLogger(),
      canReindex: () => ok(undefined),
      reindexNote: async () => {
        reindexStarted = true;
        await reindexGate;
        return ok({ indexed: true });
      },
    });

    const impact = await engine.previewImpact("pair-2", "c1");
    expect(impact.ok).toBe(true);
    if (impact.ok) {
      expect(impact.value.linkedPaths).toEqual(["C-知识库/4-实体/引用者.md"]);
      expect(impact.value.linkReplacements).toBe(3);
    }

    const phases: string[] = [];
    const confirmed = await engine.confirmMerge(
      {
        pairId: "pair-2",
        canonicalNodeId: "c1",
        redundantNodeId: "r1",
        canonicalContentHash: sha256Hex(canonicalRaw),
        redundantContentHash: sha256Hex(redundantRaw),
        body: "整合后的正文",
        name: "模型建议改名",
        aliases: [],
        tags: [],
        parents: [],
        sourceUids: ["r1"],
        conflicts: [],
      },
      (phase) => phases.push(phase),
    );

    // 关键验证：confirmMerge 不等待 reindex 完成即返回！
    expect(confirmed.ok).toBe(true);
    expect(phases).toEqual([
      "prepared",
      "canonical-written",
      "links-repaired",
      "redundant-trash-pending",
      "redundant-trashed",
      "completed",
    ]);
    expect(vault.trashed).toEqual(["C-知识库/4-实体/旧概念.md"]);
    expect(duplicateStore.getPendingPairs()).toHaveLength(0);
    expect(vectorStore.vectors.has("r1")).toBe(false);

    const updatedRef = vault.contents.get("C-知识库/4-实体/引用者.md") ?? "";
    expect(updatedRef).toContain("[[C-知识库/4-实体/新名称|新名称]]");
    expect(updatedRef).toContain("[[C-知识库/4-实体/新名称|自定义说明]]");
    expect(updatedRef).toContain("\"[[C-知识库/4-实体/新名称]]\"");

    // 确认保留主笔记原 name 与文件名一致，并把模型建议改名收入 aliases
    const updatedCanonical = vault.contents.get("C-知识库/4-实体/新名称.md") ?? "";
    expect(updatedCanonical).toContain("name: \"新名称\"");
    expect(updatedCanonical).toContain("模型建议改名");

    // 确认后台 reindex 被触发并放行
    await new Promise((r) => setTimeout(r, 10));
    expect(reindexStarted).toBe(true);
    releaseReindex();

    // 完成后操作日志不再积压已完成项
    const persistedOps = JSON.parse(
      await readFile(path.join(tmpDir, MERGE_OPERATIONS_RELATIVE_PATH), "utf8"),
    ) as { version: string; operations: unknown[] };
    expect(persistedOps.version).toBe("1.0.0");
    expect(persistedOps.operations).toHaveLength(0);
    await queue.dispose();
  });

  it("resumes v1 canonical-indexed merge operation and preserves redundant note if modified before trash", async () => {
    const settingsStore = makeSettingsStore({ enableSemanticIndexing: false });
    const vault = createMemoryVault();
    const vectorStore = createMemoryVectorStore();
    const duplicateStore = createMemoryDuplicateStore([
      { id: "pair-3", nodeIdA: "c3", nodeIdB: "r3", type: "entity", similarity: 0.91, status: "pending" },
    ]);
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();

    const canonicalRaw = `---\ncruid: "c3"\ntype: entity\nname: "主节点"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n主内容`;
    const redundantRaw = `---\ncruid: "r3"\ntype: entity\nname: "冗余节点"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n冗余内容`;
    vault.setFile("C-知识库/4-实体/主节点.md", canonicalRaw);
    const rFile = vault.setFile("C-知识库/4-实体/冗余节点.md", redundantRaw);

    const opsFile = path.join(tmpDir, MERGE_OPERATIONS_RELATIVE_PATH);
    await mkdir(path.dirname(opsFile), { recursive: true });
    await writeFile(
      opsFile,
      JSON.stringify({
        version: "1.0.0",
        operations: [
          {
            id: "pair-3:c3",
            version: "1.0.0",
            phase: "canonical-indexed",
            canonicalTargetContent: canonicalRaw,
            completedPaths: ["C-知识库/4-实体/主节点.md"],
            updatedAt: Date.now(),
            preview: {
              pairId: "pair-3",
              type: "entity",
              similarity: 0.91,
              canonical: { nodeId: "c3", path: "C-知识库/4-实体/主节点.md", content: canonicalRaw, contentHash: sha256Hex(canonicalRaw), frontmatter: { cruid: "c3", type: "entity", name: "主节点", status: "draft", created: "", updated: "", aliases: [], tags: [], parents: [] } },
              redundant: { nodeId: "r3", path: "C-知识库/4-实体/冗余节点.md", content: redundantRaw, contentHash: sha256Hex(redundantRaw), frontmatter: { cruid: "r3", type: "entity", name: "冗余节点", status: "draft", created: "", updated: "", aliases: [], tags: [], parents: [] } },
              draft: { pairId: "pair-3", canonicalNodeId: "c3", redundantNodeId: "r3", canonicalContentHash: sha256Hex(canonicalRaw), redundantContentHash: sha256Hex(redundantRaw), body: "主内容", name: "主节点", aliases: [], tags: [], parents: [], sourceUids: ["r3"], conflicts: [] },
              linkRepairPlan: { entries: [], replacementCount: 0, skipped: [] },
            },
          },
        ],
      }),
      "utf8",
    );

    const engine = new DuplicateMergeEngine({
      pluginDir: tmpDir,
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore,
      duplicateStore,
      llm: createMockLlm(settingsStore),
      queue,
      ...ports,
      logger: makeLogger(),
      canReindex: () => ok(undefined),
      reindexNote: async () => ok({ indexed: true }),
    });

    await engine.initialize();
    expect(engine.getRecoveryOperations()).toHaveLength(1);

    // 冗余笔记在回收站前被修改 -> 拒绝移入回收站并保留恢复记录
    vault.contents.set(rFile.path, `${redundantRaw}\n用户新编辑`);
    const blocked = await engine.resumeMerge("pair-3:c3");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("E321_MERGE_CONTENT_CHANGED");
    expect(vault.trashed).toHaveLength(0);
    expect(engine.getRecoveryOperations()).toHaveLength(1);

    // 还原后恢复完成
    vault.contents.set(rFile.path, redundantRaw);
    const resumed = await engine.resumeMerge("pair-3:c3");
    expect(resumed.ok).toBe(true);
    expect(vault.trashed).toEqual(["C-知识库/4-实体/冗余节点.md"]);
    expect(engine.getRecoveryOperations()).toHaveLength(0);
    await queue.dispose();
  });

  it("warns without aborting cards task when markEvergreen fails", async () => {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    vault.notesStore.markEvergreen = async () => err("E303_STORAGE_ERROR", "只读文件");
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();
    const llm = createMockLlm(settingsStore, {
      chat: async () => ok({ content: "Q: 卡\nA: 答" }),
    });
    const sourceFile = vault.setFile(
      "C-知识库/4-实体/只读.md",
      `---\ncruid: "ro1"\ntype: entity\nname: "只读"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n正文内容\n`,
    );
    const svc = new VerifyCardsWorkflow({
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
    });
    const res = await svc.startCards(sourceFile);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.warning).toBeTruthy();
    await queue.drain();
    expect(vault.contents.get("D-习题库/4-实体/只读-decks.md")).toContain("Q: 卡");
    await queue.dispose();
  });
});

describe("tasks retried after a restart", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-restart-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("rebuilds the missing payload of write, verify, cards and merge tasks from the notes", async () => {
    const settingsStore = makeSettingsStore({ enableAutoVerify: false, enableSemanticIndexing: false });
    const vault = createMemoryVault();
    const addNote = (cruid: string, name: string, body: string, parents = "[]"): string => {
      const filePath = `C-知识库/4-实体/${name}.md`;
      vault.setFile(
        filePath,
        `---\ncruid: "${cruid}"\ntype: entity\nname: "${name}"\nstatus: seed\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: ${parents}\n---\n\n${body}`,
      );
      return filePath;
    };
    const failedTask = (stageId: string, nodeId: string, filePath: string, order: number, workflowId: string) => ({
      id: `task-${stageId}`,
      workflowId,
      nodeId,
      stageId,
      state: "failed",
      queueOrder: order,
      filePath,
      conceptType: "entity",
      createdAt: 1,
      updatedAt: 1,
      attempt: 1,
      error: { code: "E310_INVALID_STATE", message: "缺少上下文", kind: "known" },
    });
    const writePath = addNote("w1", "熵 (Entropy)", "## 定义\n状态不确定性的度量\n", "[\"[[热力学]]\"]");
    const verifyPath = addNote("v1", "焓 (Enthalpy)", "焓的正文");
    const cardsPath = addNote("k1", "功 (Work)", "功的正文");
    const canonicalPath = addNote("c1", "主概念", "主内容");
    addNote("r1", "旧概念", "旧内容");
    await mkdir(path.dirname(path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH)), { recursive: true });
    await writeFile(
      path.join(tmpDir, QUEUE_STATE_RELATIVE_PATH),
      JSON.stringify({
        version: "1.0.0",
        paused: false,
        nextQueueOrder: 5,
        tasks: [
          failedTask("core", "w1", writePath, 1, "create-1"),
          failedTask("verify", "v1", verifyPath, 2, "verify-1"),
          failedTask("cards", "k1", cardsPath, 3, "cards-1"),
          failedTask("merge", "c1", canonicalPath, 4, "merge-pair-1"),
        ],
      }),
    );

    const ports = createMockPorts();
    const buildWriteStage = vi.spyOn(ports.promptBuilder, "buildWriteStage");
    const buildVerify = vi.spyOn(ports.promptBuilder, "buildVerify");
    const buildCards = vi.spyOn(ports.promptBuilder, "buildCards");
    const buildMerge = vi.spyOn(ports.promptBuilder, "buildMerge");
    const llm = createMockLlm(settingsStore, {
      chat: async (req) => {
        if (req.requestLabel === "verify") return ok({ content: "核查完成" });
        if (req.requestLabel === "cards") return ok({ content: "Q: 问\nA: 答" });
        if (req.requestLabel === "tag") return ok({ content: JSON.stringify({ aliases: [], tags: [] }) });
        if (req.requestLabel === "duplicate-merge") {
          return ok({
            content: JSON.stringify({
              body: "合并正文", name: "主概念", aliases: [], tags: [], parents: [], sourceUids: [], conflicts: [],
            }),
          });
        }
        return ok({ content: JSON.stringify({ text: "写作内容" }) });
      },
    });
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const deps = {
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore: createMemoryVectorStore(),
      duplicateStore: createMemoryDuplicateStore([
        { id: "pair-1", nodeIdA: "c1", nodeIdB: "r1", type: "entity", similarity: 0.9, status: "pending" },
      ]),
      llm,
      queue,
      ...ports,
      logger: makeLogger(),
    };
    new CreateExpandWorkflow(deps);
    new VerifyCardsWorkflow(deps);
    const engine = new DuplicateMergeEngine({
      ...deps,
      pluginDir: tmpDir,
      canReindex: () => ok(undefined),
      reindexNote: async () => ok({ indexed: true }),
    });

    await queue.initialize();
    await queue.retryAllFailed();
    await queue.drain();

    expect(queue.getSnapshot().tasks.filter((task) => task.state !== "completed")).toEqual([]);
    expect(buildWriteStage.mock.calls[0][1].concept).toMatchObject({
      type: "entity",
      name: { chinese: "熵", english: "Entropy" },
      coreDefinition: "状态不确定性的度量",
      parents: ["[[热力学]]"],
    });
    expect(buildVerify).toHaveBeenCalledWith({ title: "焓 (Enthalpy)", type: "entity", body: "焓的正文" });
    expect(buildCards).toHaveBeenCalledWith({ title: "功 (Work)", type: "entity", body: "功的正文" });
    expect(buildMerge.mock.calls[0][0]).toMatchObject({ canonical: { nodeId: "c1" }, redundant: { nodeId: "r1" } });
    const draft = await engine.loadMergeDraft("pair-1");
    expect(draft.ok && draft.value?.body).toBe("# 主概念\n\n合并正文");
    await queue.dispose();
  });
});

describe("concept identity and hierarchy", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-hierarchy-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const DOMAIN_DIR = "C-知识库/1-领域";
  const ISSUE_DIR = "C-知识库/2-议题";

  /** 哲学 ⊃ 形而上学；议题均先从《哲学》创建。 */
  function setup(metaphysicsBody = "") {
    const settingsStore = makeSettingsStore();
    const vault = createMemoryVault();
    const add = (dir: string, type: CRType, uid: string, name: string, parents: string[], body = "", aliases: string[] = []) => {
      const fm = {
        cruid: uid, type, name, status: "draft", created: "2026-01-01 00:00:00", updated: "2026-01-01 00:00:00",
        aliases, tags: [], parents,
      };
      const links = [...body.matchAll(/\[\[[^\]]+\]\]/g)].map((m) => ({ original: m[0] }));
      return vault.setFile(`${dir}/${name}.md`, serializeFrontmatter(fm, body), {
        frontmatter: fm,
        links,
      } as unknown as CachedMetadata);
    };
    Object.assign(vault.app.metadataCache, {
      getFirstLinkpathDest: (target: string) =>
        vault.app.vault.getMarkdownFiles().find((f) => f.path === `${target}.md` || f.basename === target) ?? null,
    });
    add(DOMAIN_DIR, "domain", "phil", "哲学 (Philosophy)", []);
    const metaphysics = add(DOMAIN_DIR, "domain", "meta", "形而上学 (Metaphysics)", ["[[哲学 (Philosophy)]]"], metaphysicsBody);
    add(DOMAIN_DIR, "domain", "mind", "心灵哲学 (Philosophy of Mind)", ["[[哲学 (Philosophy)]]"]);
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const ports = createMockPorts();
    const deps = {
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore: createMemoryVectorStore(),
      duplicateStore: createMemoryDuplicateStore([
        { id: "pair-1", nodeIdA: "a", nodeIdB: "b", type: "issue", similarity: 0.95, status: "pending" },
      ]),
      queue,
      ...ports,
      logger: makeLogger(),
    };
    return { settingsStore, vault, add, metaphysics, queue, ports, deps };
  }

  it("refuses to create a note whose name differs only in punctuation, but allows another type", async () => {
    const { settingsStore, vault, add, queue, deps } = setup();
    add(ISSUE_DIR, "issue", "a", "心身问题 (Mind-Body Problem)", ["[[哲学 (Philosophy)]]"]);
    const workflow = new CreateExpandWorkflow({ ...deps, llm: createMockLlm(settingsStore) });
    const concept: ConfirmedConcept = {
      type: "issue",
      name: { chinese: "心身问题", english: "Mind–Body Problem" },
      coreDefinition: "",
      source: "define",
      parents: [],
    };

    const refused = await workflow.confirmCreate(concept);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("E302_FILE_ALREADY_EXISTS");
      expect(refused.error.message).toContain("心身问题 (Mind-Body Problem)");
    }
    expect(vault.files.has(`${ISSUE_DIR}/心身问题 (Mind–Body Problem).md`)).toBe(false);
    expect((await workflow.confirmCreate({ ...concept, type: "theory" })).ok).toBe(true);
    await queue.drain();
    await queue.dispose();
  });

  it("matches same English name or alias across different Chinese translations, while guarding short acronyms", () => {
    const { settingsStore, add, deps } = setup();
    add(ISSUE_DIR, "issue", "a", "实在论之争 (Realism versus Anti-Realism)", [], "", ["Realism–Anti-Realism Debate"]);
    add(ISSUE_DIR, "issue", "b", "尤西弗罗困境 (Euthyphro Dilemma)", []);
    add(ISSUE_DIR, "issue", "c", "道德困境 (Ethical Dilemma)", [], "", ["Moral Dilemma"]);
    add(ISSUE_DIR, "issue", "d", "量子电动力学 (QED)", []);
    const workflow = new CreateExpandWorkflow({ ...deps, llm: createMockLlm(settingsStore) });
    const find = (chinese: string, english: string, strict: boolean) =>
      workflow.findSameNameNote("issue", { chinese, english }, strict)?.name;

    expect(find("实在论之争", "Realism-Anti-Realism Debate", true)).toBe("实在论之争 (Realism versus Anti-Realism)");
    expect(find("实在论之争", "Another Concept", true)).toBeUndefined();
    expect(find("实在论之争", "Another Concept", false)).toBe("实在论之争 (Realism versus Anti-Realism)");
    // 同英文名异译名（直连与别名）在 strict 与非 strict 下都能命中
    expect(find("游叙弗伦困境", "Euthyphro Dilemma", true)).toBe("尤西弗罗困境 (Euthyphro Dilemma)");
    expect(find("游叙弗伦困境", "Euthyphro Dilemma", false)).toBe("尤西弗罗困境 (Euthyphro Dilemma)");
    expect(find("道德两难", "Moral Dilemma", true)).toBe("道德困境 (Ethical Dilemma)");
    // 过短缩写（<4 字符）跨不同中文名不误撞
    expect(find("证毕", "QED", true)).toBeUndefined();
    expect(find("证毕", "QED", false)).toBeUndefined();
  });

  it("expanding fills empty parents and repairs variant links without overwriting existing parents, and reads both v1/v2 headings", async () => {
    const variant = `[[${ISSUE_DIR}/心身问题 (Mind–Body Problem)|心身问题 (Mind–Body Problem)]]`;
    const { settingsStore, vault, add, metaphysics, queue, deps } = setup(
      `\n## 子领域\n- [[${DOMAIN_DIR}/本体论 (Ontology)]]：子领域\n\n## 核心议题\n- [[${ISSUE_DIR}/共相问题 (Problem of Universals)]]：甲\n- ${variant}：乙\n- [[${ISSUE_DIR}/已归位 (Settled)]]：丙\n`,
    );
    const universals = add(ISSUE_DIR, "issue", "u", "共相问题 (Problem of Universals)", []);
    const mindBody = add(ISSUE_DIR, "issue", "a", "心身问题 (Mind-Body Problem)", ["[[心灵哲学 (Philosophy of Mind)]]"]);
    add(ISSUE_DIR, "issue", "s", "已归位 (Settled)", [`[[${DOMAIN_DIR}/形而上学 (Metaphysics)]]`]);
    const workflow = new CreateExpandWorkflow({ ...deps, llm: createMockLlm(settingsStore) });

    const candidates = await workflow.buildExpandCandidates(metaphysics);
    expect(candidates.ok).toBe(true);
    if (!candidates.ok) return;
    // 兼容 v1 的「## 子领域」标题，同时保留「## 核心议题」
    expect(candidates.value.map((c) => [c.name.chinese, c.type, c.exists, c.update?.parents, c.update?.brokenTarget])).toEqual([
      ["本体论", "domain", false, undefined, undefined],
      ["共相问题", "issue", true, ["[[形而上学 (Metaphysics)]]"], undefined],
      ["心身问题", "issue", true, undefined, `${ISSUE_DIR}/心身问题 (Mind–Body Problem)`],
      ["已归位", "issue", true, undefined, undefined],
    ]);
    expect(candidates.value[3].update).toBeUndefined();

    const results = await workflow.confirmExpand(candidates.value.slice(1, 3));
    expect(results.every((r) => r.result.ok)).toBe(true);
    expect(queue.getSnapshot().tasks).toEqual([]);
    const parentsOf = async (file: TFile) => {
      const read = await vault.notesStore.readFrontmatter(file);
      return read.ok ? read.value.parents : [];
    };
    // 原本无上级的笔记补上上级；已有上级的笔记保持原上级不被覆写，只修断链
    expect(await parentsOf(universals)).toEqual(["[[形而上学 (Metaphysics)]]"]);
    expect(await parentsOf(mindBody)).toEqual(["[[心灵哲学 (Philosophy of Mind)]]"]);
    const body = vault.contents.get(metaphysics.path)!;
    expect(body).toContain(`[[${ISSUE_DIR}/心身问题 (Mind-Body Problem)|心身问题 (Mind-Body Problem)]]`);
    expect(body).not.toContain(variant);
    await queue.dispose();
  });

  it("does not re-attach an existing note to a broader domain", async () => {
    const { settingsStore, vault, add, queue, deps } = setup();
    add(ISSUE_DIR, "issue", "u", "共相问题 (Problem of Universals)", ["[[形而上学 (Metaphysics)]]"]);
    const philosophy = add(DOMAIN_DIR, "domain", "phil", "哲学 (Philosophy)", [], `\n## 核心议题\n- [[${ISSUE_DIR}/共相问题 (Problem of Universals)]]：甲\n`);
    const workflow = new CreateExpandWorkflow({ ...deps, llm: createMockLlm(settingsStore) });
    const candidates = await workflow.buildExpandCandidates(philosophy);
    expect(candidates.ok && candidates.value.map((c) => [c.exists, c.update])).toEqual([[true, undefined]]);
    expect(vault.files.size).toBe(4);
    await queue.dispose();
  });

  it("filters residual domain buckets, deduplicates cross-group entries preferring bilingual names, and matches Chinese aliases", async () => {
    const { settingsStore, add, queue, deps } = setup();
    add(DOMAIN_DIR, "domain", "mag", "磁性材料化学 (Chemistry of Magnetic Materials)", [], "", ["磁性材料"]);
    add(DOMAIN_DIR, "domain", "eng", "能源材料化学 (Energy Materials Chemistry)", [], "", ["能源材料", "Energy Materials"]);
    const social = add(
      DOMAIN_DIR,
      "domain",
      "soc",
      "社会科学 (Social Science)",
      [],
      [
        "",
        "## 子领域",
        "- [[其他社会科学 (Other Social Sciences)]]：兜底桶",
        "- [[Misc Topics]]：英文兜底桶",
        "- [[经济学]]：单语先出现",
        "- [[经济学 (Economics)]]：双语后出现",
        "- [[心理学 (Psychology)]]：正常学科",
      ].join("\n"),
    );
    const workflow = new CreateExpandWorkflow({ ...deps, llm: createMockLlm(settingsStore) });

    const candidates = await workflow.buildExpandCandidates(social);
    expect(candidates.ok).toBe(true);
    if (!candidates.ok) return;
    expect(candidates.value.map((c) => [c.name.chinese, c.name.english])).toEqual([
      ["经济学", "Economics"],
      ["心理学", "Psychology"],
    ]);

    expect(workflow.findSameNameNote("domain", { chinese: "能源材料", english: "Energy Materials" }, true)?.name).toBe(
      "能源材料化学 (Energy Materials Chemistry)",
    );
    expect(workflow.findSameNameNote("domain", { chinese: "磁性材料", english: "Magnetic Materials" }, true)).toBeUndefined();
    expect(workflow.findSameNameNote("domain", { chinese: "磁性材料", english: "Magnetic Materials" }, false)?.name).toBe(
      "磁性材料化学 (Chemistry of Magnetic Materials)",
    );
    expect(workflow.findSameNameNote("domain", { chinese: "磁性材料", english: "" }, true)?.name).toBe(
      "磁性材料化学 (Chemistry of Magnetic Materials)",
    );
    await queue.dispose();
  });

  it("keeps only the most specific parents in a merge draft", async () => {
    const { settingsStore, add, queue, deps } = setup();
    add(ISSUE_DIR, "issue", "a", "人格同一性 (Personal Identity)", [`[[${DOMAIN_DIR}/哲学 (Philosophy)]]`], "甲");
    add(ISSUE_DIR, "issue", "b", "个人同一性 (Personal Identity)", [
      `[[${DOMAIN_DIR}/形而上学 (Metaphysics)]]`,
      "[[心灵哲学 (Philosophy of Mind)]]",
    ], "乙");
    const engine = new DuplicateMergeEngine({
      ...deps,
      pluginDir: tmpDir,
      llm: createMockLlm(settingsStore, {
        chat: async () => ok({
          content: JSON.stringify({
            body: "合并正文", name: "人格同一性 (Personal Identity)", aliases: [], tags: [],
            parents: ["[[哲学 (Philosophy)]]"], sourceUids: [], conflicts: [],
          }),
        }),
      }),
      canReindex: () => ok(undefined),
      reindexNote: async () => ok({ indexed: true }),
    });
    expect((await engine.startMergeDraft("pair-1", "a")).ok).toBe(true);
    await queue.drain();
    const draft = await engine.loadMergeDraft("pair-1");
    expect(draft.ok && draft.value?.parents).toEqual(["[[形而上学 (Metaphysics)]]", "[[心灵哲学 (Philosophy of Mind)]]"]);
    await queue.dispose();
  });

  it("links a freshly written section to the existing spelling", () => {
    const rendered = renderStructuredFields({
      type: "domain",
      fields: { issues: [{ name: "心身问题 (Mind–Body Problem)", description: "乙" }] },
      directoryScheme: createDefaultSettings().directoryScheme,
      resolveExisting: () => ({ path: `${ISSUE_DIR}/心身问题 (Mind-Body Problem).md`, name: "心身问题 (Mind-Body Problem)" }),
    });
    expect(rendered).toContain(`[[${ISSUE_DIR}/心身问题 (Mind-Body Problem)|心身问题 (Mind-Body Problem)]]`);
  });
});

function noteRaw(cruid: string, name: string, body: string, extra: Partial<CRFrontmatter> = {}): string {
  return serializeFrontmatter({
    cruid, type: "entity", name, status: "draft", created: "2026-01-01 00:00:00", updated: "2026-01-01 00:00:00",
    aliases: [], tags: [], parents: [], ...extra,
  }, body);
}

describe("write resume, verify repair, merge invariants and link repair", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "cr-harden-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const completeCore = "# 熵 (Entropy)\n\n## 定义\n内容\n\n## 分类体系\n- 属\n\n## 核心属性\n- 广延量\n";

  function setup(chat?: (req: ChatRequest) => Promise<Result<ChatResponse>>, pairs: DuplicatePair[] = []) {
    const settingsStore = makeSettingsStore({ enableSemanticIndexing: false });
    const vault = createMemoryVault();
    const queue = new TaskQueue({ pluginDir: tmpDir, settingsStore, logger: makeLogger() });
    const deps = {
      app: vault.app,
      settingsStore,
      notesStore: vault.notesStore,
      vectorStore: createMemoryVectorStore(),
      duplicateStore: createMemoryDuplicateStore(pairs),
      llm: createMockLlm(settingsStore, { chat }),
      queue,
      ...createMockPorts(),
      logger: makeLogger(),
    };
    return { vault, queue, deps };
  }

  it("detects completed write stages without mistaking a seed stub", () => {
    expect(hasCompletedWriteStage("## 定义\n内容", "entity", "core")).toBe(false);
    expect(hasCompletedWriteStage(completeCore, "entity", "core")).toBe(true);
    expect(hasCompletedWriteStage(completeCore, "entity", "synthesis")).toBe(false);
    expect(hasCompletedWriteStage("```md\n## 因果链条\nx\n```", "mechanism", "process")).toBe(false);
    expect(hasCompletedWriteStage("## 因果链条\n\n## 调控因素\nx", "mechanism", "process")).toBe(false);
    expect(hasCompletedWriteStage("## 因果链条\n\n# 新标题\nx", "mechanism", "process")).toBe(false);
    expect(hasCompletedWriteStage("```md\n```not-closing\n## 因果链条\nx\n```", "mechanism", "process")).toBe(false);
    expect(hasCompletedWriteStage(completeCore, "entity", "process")).toBe(false);
  });

  it("resumes a seed note from the first incomplete stage", async () => {
    const labels: string[] = [];
    const { vault, queue, deps } = setup(async (req) => {
      labels.push(req.requestLabel ?? "");
      return ok({ content: req.requestLabel === "tag" ? "{}" : JSON.stringify({ text: "综合" }) });
    });
    const file = vault.setFile("C-知识库/4-实体/熵 (Entropy).md", noteRaw("s1", "熵 (Entropy)", completeCore, { status: "seed" }));
    const workflow = new CreateExpandWorkflow(deps);
    const vaultContextSpy = vi.spyOn(workflow as unknown as { buildVaultContext: () => Promise<unknown> }, "buildVaultContext");

    await queue.enqueue({ workflowId: "w", nodeId: "s1", stageId: "core", noteTitle: "熵 (Entropy)", filePath: file.path, conceptType: "entity" });
    await queue.drain();

    expect(labels).toContain("entity:synthesis");
    expect(labels).not.toContain("entity:core");
    expect(vaultContextSpy).not.toHaveBeenCalled();
    const read = await vault.notesStore.readNote(file);
    expect(read.ok && read.value.frontmatter.status).toBe("draft");
    await queue.dispose();
  });

  it("repairs verify reports after inserting positioned citations", async () => {
    const content = "### 结论\\n\\n主张成立。行内 $$E=mc^2$$ 公式";
    const { vault, queue, deps } = setup(async () => ok({
      content,
      citations: [{ url: "https://example.com/a", title: "A", startIndex: 0, endIndex: content.indexOf("。") + 1 }],
    }));
    const file = vault.setFile("C-知识库/4-实体/核查.md", noteRaw("v1", "核查", "正文"));
    new VerifyCardsWorkflow(deps);

    await queue.enqueue({ workflowId: "w", nodeId: "v1", stageId: "verify", noteTitle: "核查", filePath: file.path, conceptType: "entity" });
    await queue.drain();

    const raw = vault.contents.get(file.path) ?? "";
    expect(raw).toContain("### 结论\n\n主张成立。 [A](https://example.com/a)行内 \n$$\nE=mc^2\n$$\n 公式");
    expect(raw).not.toContain("\\n");
    await queue.dispose();
  });

  it("normalizes the merged H1 heading", () => {
    expect(ensureMergedHeading("```markdown\n# 旧名\\n\\n正文\n```", "新名")).toBe("# 新名\n\n正文");
    expect(ensureMergedHeading("# 旧名\r\n\r\n正文", "新名")).toBe("# 新名\r\n\r\n正文");
    expect(ensureMergedHeading("\n\n## 定义\n内容\n", "新名")).toBe("# 新名\n\n## 定义\n内容");
    expect(ensureMergedHeading("", "新名")).toBe("# 新名");
  });

  it.each([
    ["evergreen", "draft"],
    ["seed", "seed"],
  ] as const)("writes a %s canonical note as %s with deduplicated metadata", async (before, after) => {
    const { vault, queue, deps } = setup(undefined, [
      { id: "p", nodeIdA: "c", nodeIdB: "r", type: "entity", similarity: 0.9, status: "pending" },
    ]);
    const canonicalRaw = noteRaw("c", "主概念", "主内容", { status: before });
    const redundantRaw = noteRaw("r", "旧概念", "旧内容");
    vault.setFile("C-知识库/4-实体/主概念.md", canonicalRaw);
    vault.setFile("C-知识库/4-实体/旧概念.md", redundantRaw);
    const engine = new DuplicateMergeEngine({
      ...deps,
      pluginDir: tmpDir,
      canReindex: () => ok(undefined),
      reindexNote: async () => ok({ indexed: true }),
    });

    const confirmed = await engine.confirmMerge({
      pairId: "p", canonicalNodeId: "c", redundantNodeId: "r",
      canonicalContentHash: sha256Hex(canonicalRaw), redundantContentHash: sha256Hex(redundantRaw),
      body: "# 旧概念\n\n合并正文", name: "主概念",
      aliases: ["Nagelian reduction", "Nagelian Reduction"], tags: ["#Ernest_Nagel", "Ernest-Nagel"],
      parents: [], sourceUids: ["r"], conflicts: [],
    });

    expect(confirmed.ok).toBe(true);
    const raw = vault.contents.get("C-知识库/4-实体/主概念.md") ?? "";
    const parsed = parseSimpleFrontmatter(raw);
    expect(parsed?.frontmatter.status).toBe(after);
    expect(parsed?.frontmatter.aliases).toEqual(["Nagelian reduction"]);
    expect(parsed?.frontmatter.tags).toEqual(["Ernest_Nagel"]);
    expect(parsed?.body.trim()).toBe("# 主概念\n\n合并正文");
    await queue.dispose();
  });

  it("repoints punctuation-variant unresolved links only in knowledge notes", async () => {
    const { vault, queue, deps } = setup(async () => ok({ content: "{}" }));
    const variant = "费米能级钉扎 (Fermi Level Pinning)";
    const body = [
      `[[${variant}]] [[${variant}|自定义]] [[C-知识库/4-实体/${variant}|${variant}]]`,
      `[[${variant}.md]] [[ ${variant} ]] [[${variant}#定义]] [[${variant}#定义|自定锚点]]`,
      `![[${variant}]] \`[[${variant}]]\``,
      "```",
      `[[${variant}]]`,
      "```",
      `[[其他目录/${variant}]]`,
    ].join("\n");
    const unresolved = { [variant]: 7, [`C-知识库/4-实体/${variant}`]: 1, [`其他目录/${variant}`]: 1 };
    const refRaw = [
      "---",
      "cruid: ref",
      "type: entity",
      "name: 引用",
      "status: draft",
      "created: 2026-01-01 00:00:00",
      "updated: 2026-01-01 00:00:00",
      "aliases: [\"含`反引号\"]",
      "tags: []",
      "parents:",
      `  - "[[${variant}]]"`,
      "---",
      "",
      body,
    ].join("\n");
    vault.setFile("C-知识库/4-实体/引用.md", refRaw);
    const userRaw = `[[${variant}]]`;
    vault.setFile("日记.md", userRaw);
    (vault.app.metadataCache as unknown as { unresolvedLinks: unknown }).unresolvedLinks = {
      "C-知识库/4-实体/引用.md": unresolved,
      "日记.md": unresolved,
    };
    const workflow = new CreateExpandWorkflow(deps);

    const created = await workflow.confirmCreate({
      type: "entity",
      name: { chinese: "费米能级钉扎", english: "Fermi-Level Pinning" },
      coreDefinition: "",
      source: "define",
      parents: [],
    });
    expect(created.ok).toBe(true);
    const next = vault.contents.get("C-知识库/4-实体/引用.md") ?? "";
    const name = "费米能级钉扎 (Fermi-Level Pinning)";
    const target = `C-知识库/4-实体/${name}`;
    expect(next).toContain(`  - "[[${name}]]"`);
    expect(next).toContain(`[[${target}|${name}]] [[${target}|自定义]] [[${target}|${name}]]`);
    expect(next).toContain(`[[${target}|${name}]] [[${target}|${name}]] [[${target}#定义]] [[${target}#定义|自定锚点]]`);
    expect(next).toContain(`![[${variant}]] \`[[${variant}]]\``);
    expect(next).toContain(`\`\`\`\n[[${variant}]]\n\`\`\``);
    expect(next).toContain(`[[其他目录/${variant}]]`);
    expect(vault.contents.get("日记.md")).toBe(userRaw);
    await queue.drain();
    await queue.dispose();
  });
});
