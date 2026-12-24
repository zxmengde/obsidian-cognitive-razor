import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS } from "../data/settings-store";
import type { SettingsStore } from "../data/settings-store";
import { err, ok } from "../types";
import type {
  EmbedRequest,
  EmbedResponse,
  ILogger,
  PluginSettings,
  Result,
  VectorEntry,
} from "../types";
import type { CruidCache } from "./cruid-cache";
import type { DuplicateManager } from "./duplicate-manager";
import type { ProviderManager } from "./provider-manager";
import { SemanticIndexRebuilder } from "./semantic-index-rebuilder";
import type { VectorIndex } from "./vector-index";
import { resolveVectorIndexConfig } from "./vector-config";

function createFile(path: string): TFile {
  const file = new TFile();
  file.path = path;
  file.name = path.split("/").pop() ?? path;
  file.basename = file.name.replace(/\.md$/, "");
  file.extension = "md";
  return file;
}

function note(cruid: string, name = cruid): string {
  return `---\ncruid: ${cruid}\ntype: domain\nname: "${name}"\nstatus: draft\ncreated: 2026-08-17T00:00:00+08:00\nupdated: 2026-08-17T00:00:00+08:00\naliases: []\ntags: [test]\nparents: []\n---\n\n# ${name}\n\nBody`;
}

function noteWithStatus(cruid: string, status: "seed" | "draft" | "evergreen"): string {
  return note(cruid).replace("status: draft", `status: ${status}`);
}

function createSettings(): PluginSettings {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.providers.embedding = {
    apiKey: "test-only",
    baseUrl: "https://embedding.example/v1",
    apiFormat: "disabled",
    capabilities: { nativeWebSearch: false },
    embeddingApiFormat: "openai-embeddings",
    defaultChatModel: "",
    defaultEmbedModel: "embed-model",
    enabled: true
  };
  settings.defaultProviderId = "embedding";
  settings.taskModels.index = {
    providerId: "embedding",
    model: "embed-model",
    parameters: { embeddingDimension: 3 }
  };
  return settings;
}

function createHarness(contents: Record<string, string>) {
  let settings = createSettings();
  let settingsListener: ((value: PluginSettings) => void) | undefined;
  const files = new Map(
    Object.keys(contents).map((path) => [path, createFile(path)]),
  );
  const cachedRead = vi.fn(async (file: TFile) => contents[file.path]);
  const read = vi.fn(async (file: TFile) => contents[file.path]);
  const app = {
    vault: {
      cachedRead,
      read,
      getAbstractFileByPath: (path: string) => files.get(path) ?? null,
    },
  } as unknown as App;
  const entries = [...files.entries()].map(([path, file]) => ({
    cruid: file.basename,
    path,
    file,
  }));
  const cruidCache = {
    snapshotEntries: vi.fn(async () => entries),
    getFile: vi.fn((cruid: string) => entries.find((entry) => entry.cruid === cruid)?.file ?? null),
    waitUntilReady: vi.fn(async () => undefined),
  } as unknown as CruidCache;
  const settingsStore = {
    getSettings: () => structuredClone(settings),
    subscribe: (listener: (value: PluginSettings) => void) => {
      settingsListener = listener;
      return () => { settingsListener = undefined; };
    },
  } as unknown as SettingsStore;
  const config = resolveVectorIndexConfig(settings);
  const embed = vi.fn(async (
    _request: EmbedRequest,
    _signal?: AbortSignal,
  ): Promise<Result<EmbedResponse>> => ok({ embedding: [1, 0, 0], tokensUsed: 1 }));
  // 已存向量按 uid 记录 sourceHash 与嵌入，模拟真实索引的沿用判断。
  const stored = new Map<string, { type: string; sourceHash?: string; embedding: number[] }>();
  const replaceAll = vi.fn(async (vectors: VectorEntry[]) => {
    stored.clear();
    for (const vector of vectors) stored.set(vector.uid, { type: vector.type, sourceHash: vector.sourceHash, embedding: vector.embedding });
    return ok(vectors.length);
  });
  const findReusableEmbeddings = vi.fn(async (requested: Array<{ uid: string; type: string; sourceHash: string }>): Promise<Result<Map<string, number[]>>> => ok(new Map(
    requested.flatMap((entry) => {
      const vector = stored.get(entry.uid);
      return vector && vector.type === entry.type && vector.sourceHash === entry.sourceHash
        ? [[entry.uid, vector.embedding] as [string, number[]]]
        : [];
    }),
  )));
  const rebuildFromIndex = vi.fn(async (): Promise<Result<number>> => ok(2));
  const clearAll = vi.fn(async (): Promise<Result<number>> => ok(0));
  const refreshNode = vi.fn(async (): Promise<Result<number>> => ok(0));
  const indexed = new Set<string>();
  const currentEntries = new Map<string, VectorEntry>();
  const upsert = vi.fn(async (entry: VectorEntry) => {
    indexed.add(entry.uid);
    currentEntries.set(entry.uid, entry);
    stored.set(entry.uid, { type: entry.type, sourceHash: entry.sourceHash, embedding: entry.embedding });
    return ok(undefined);
  });
  const logger: ILogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const service = new SemanticIndexRebuilder({
    app,
    cruidCache,
    providerManager: { embed } as unknown as ProviderManager,
    vectorIndex: {
      getEmbeddingProfile: () => config.profile,
      getEmbeddingModel: () => config.model,
      getEmbeddingDimension: () => config.dimension,
      replaceAll,
      findReusableEmbeddings,
      inspectStorage: async () => ok({ indexedEntries: currentEntries.size, physicalFiles: currentEntries.size, missingEntries: [], staleEntries: [], invalidEntries: [], orphanFiles: [] }),
      has: (uid: string) => indexed.has(uid),
      upsert,
    } as unknown as VectorIndex,
    duplicateManager: { rebuildFromIndex, clearAll, refreshNode } as unknown as DuplicateManager,
    settingsStore,
    logger,
  });
  return {
    service,
    removeNote: (path: string) => files.delete(path),
    contents,
    cachedRead,
    embed,
    replaceAll,
    findReusableEmbeddings,
    stored,
    rebuildFromIndex,
    clearAll,
    refreshNode,
    upsert,
    indexed,
    setSettings(next: PluginSettings) {
      settings = structuredClone(next);
      settingsListener?.(structuredClone(next));
    },
    getSettings: () => structuredClone(settings),
  };
}

describe("SemanticIndexRebuilder", () => {
  it.each(["missing", "rebuild"] as const)("rejects late results for removed notes during %s indexing", async (mode) => {
    const harness = createHarness({ "notes/a.md": note("a") });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.embed.mockImplementationOnce(async () => { await gate; return ok({ embedding: [1, 0, 0] }); });
    const pending = mode === "missing" ? harness.service.embedMissing() : harness.service.rebuild();
    await vi.waitFor(() => expect(harness.embed).toHaveBeenCalledOnce());
    harness.removeNote("notes/a.md");
    release();

    const result = await pending;

    expect(result).toMatchObject(mode === "missing"
      ? { ok: true, value: { indexed: 0, failed: 1 } }
      : { ok: false, error: { code: "E320_TASK_CONFLICT" } });
    expect(harness.upsert).not.toHaveBeenCalled();
    expect(harness.replaceAll).not.toHaveBeenCalled();
    await harness.service.dispose();
  });

  it("does not recreate a deleted note's index entry after a delayed embedding response", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.embed.mockImplementationOnce(async () => {
      await gate;
      return ok({ embedding: [1, 0, 0] });
    });
    const pending = harness.service.embedOne("a");
    await vi.waitFor(() => expect(harness.embed).toHaveBeenCalledOnce());
    harness.removeNote("notes/a.md");
    release();

    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "E320_TASK_CONFLICT" } });
    expect(harness.indexed.has("a")).toBe(false);
    expect(harness.refreshNode).not.toHaveBeenCalled();
    await harness.service.dispose();
  });

  it("generates every embedding before replacing the index and refreshing duplicates", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
    });
    const phases: string[] = [];

    const result = await harness.service.rebuild((progress) => phases.push(progress.phase));

    expect(result).toEqual(ok({
      totalNotes: 2,
      indexed: 2,
      reused: 0,
      skipped: 0,
      duplicatePairs: 2,
      duplicateRefreshFailed: false,
    }));
    expect(harness.embed).toHaveBeenCalledTimes(2);
    expect(harness.replaceAll).toHaveBeenCalledOnce();
    expect(harness.rebuildFromIndex).toHaveBeenCalledOnce();
    expect(phases).toContain("scanning");
    expect(phases).toContain("embedding");
    expect(phases).toContain("committing");
    expect(phases).toContain("duplicates");
    expect(harness.embed.mock.calls.every(([request]) => request.dimensions === 3)).toBe(true);
  });


  it("keeps the old index when every embedding request fails", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    harness.embed.mockResolvedValue(err("E204_PROVIDER_ERROR", "offline"));

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({
      ok: false,
      error: { code: "E204_PROVIDER_ERROR" },
    });
    expect(harness.replaceAll).not.toHaveBeenCalled();
    expect(harness.rebuildFromIndex).not.toHaveBeenCalled();
  });

  it("keeps the old index when every cached note is invalid", async () => {
    const harness = createHarness({ "notes/a.md": "not a Cognitive Razor note" });

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({ ok: false, error: { code: "E101_INVALID_INPUT" } });
    expect(harness.embed).not.toHaveBeenCalled();
    expect(harness.replaceAll).not.toHaveBeenCalled();
  });

  it("commits successful notes and reports partial embedding failures", async () => {
    const harness = createHarness({
      "notes/a.md": note("a"),
      "notes/b.md": note("b"),
    });
    harness.embed
      .mockResolvedValueOnce(ok({ embedding: [1, 0, 0] }))
      .mockResolvedValueOnce(err("E204_PROVIDER_ERROR", "offline"));

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({ ok: true, value: { indexed: 1, skipped: 1 } });
    expect(harness.replaceAll).toHaveBeenCalledWith([
      { uid: "a", type: "domain", embedding: [1, 0, 0], sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
  });

  it("cancels and preserves the old index when embedding settings change", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    harness.embed.mockImplementation(async (_request, signal?: AbortSignal) => {
      const changed = harness.getSettings();
      changed.taskModels.index.model = "other-model";
      harness.setSettings(changed);
      expect(signal?.aborted).toBe(true);
      return err("E310_INVALID_STATE", "cancelled");
    });

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({ ok: false, error: { code: "E310_INVALID_STATE" } });
    expect(harness.replaceAll).not.toHaveBeenCalled();
  });

  it("honors explicit cancellation and rejects a concurrent rebuild", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    harness.embed.mockImplementation(async (_request, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(err("E310_INVALID_STATE", "cancelled")), {
        once: true,
      });
    }));

    const rebuilding = harness.service.rebuild();
    await vi.waitFor(() => expect(harness.embed).toHaveBeenCalledOnce());
    expect(await harness.service.rebuild()).toMatchObject({
      ok: false,
      error: { code: "E320_TASK_CONFLICT" },
    });
    harness.service.cancel();

    expect(await rebuilding).toMatchObject({ ok: false, error: { code: "E310_INVALID_STATE" } });
    expect(harness.replaceAll).not.toHaveBeenCalled();
  });

  it("discards an embedding result delivered after cancellation and permits a fresh rebuild", async () => {
    const harness = createHarness({ 'notes/a.md': note('a') });
    const normalEmbed = harness.embed.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    harness.embed.mockImplementationOnce(async (...args) => {
      await gate;
      return normalEmbed(...args);
    });
    const rebuilding = harness.service.rebuild();
    await vi.waitFor(() => expect(harness.embed).toHaveBeenCalledOnce());
    harness.service.cancel(); release();
    expect(await rebuilding).toMatchObject({ ok: false, error: { code: 'E310_INVALID_STATE' } });
    expect(harness.replaceAll).not.toHaveBeenCalled();
    expect(harness.rebuildFromIndex).not.toHaveBeenCalled();
    expect(await harness.service.rebuild()).toMatchObject({ ok: true, value: { indexed: 1 } });
    expect(harness.replaceAll).toHaveBeenCalledOnce();
  });

  it("reports duplicate refresh failure without rolling back a committed index", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    harness.rebuildFromIndex.mockResolvedValue(err("E303_DISK_FULL", "disk full"));

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({
      ok: true,
      value: {
        indexed: 1,
        duplicateRefreshFailed: true,
        duplicatePairs: undefined,
      },
    });
    expect(harness.replaceAll).toHaveBeenCalledOnce();
  });

  it("clears stale duplicate state instead of recomputing when detection is disabled", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    const settings = harness.getSettings();
    settings.enableDuplicateDetection = false;
    harness.setSettings(settings);

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({
      ok: true,
      value: { indexed: 1, duplicateRefreshFailed: false, duplicatePairs: undefined },
    });
    expect(harness.clearAll).toHaveBeenCalledOnce();
    expect(harness.rebuildFromIndex).not.toHaveBeenCalled();
  });

  it("waits for an active request during disposal and rejects future rebuilds", async () => {
    const harness = createHarness({ "notes/a.md": note("a") });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.embed.mockImplementation(async () => {
      await gate;
      return err("E310_INVALID_STATE", "cancelled");
    });

    const rebuilding = harness.service.rebuild();
    await vi.waitFor(() => expect(harness.embed).toHaveBeenCalledOnce());
    let disposed = false;
    const disposal = harness.service.dispose().then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false);
    release();
    await Promise.all([rebuilding, disposal]);

    expect(await harness.service.rebuild()).toMatchObject({
      ok: false,
      error: { code: "E310_INVALID_STATE" },
    });
  });

  it("only lists draft and evergreen notes as eligible and reports missing vectors", async () => {
    const harness = createHarness({
      "notes/seed.md": noteWithStatus("seed", "seed"),
      "notes/draft.md": noteWithStatus("draft", "draft"),
      "notes/evergreen.md": noteWithStatus("evergreen", "evergreen"),
    });
    await harness.service.embedOne("evergreen");
    await expect(harness.service.scanStatus()).resolves.toEqual(ok({
      eligible: 2,
      indexed: 1,
      missing: 1,
      missingNotes: [{ cruid: "draft", name: "draft", path: "notes/draft.md", type: "domain", status: "draft" }],
    }));
  });

  it("重新生成单篇向量后只刷新该节点的重复关系", async () => {
    const harness = createHarness({ "notes/a.md": note("a", "Alpha") });

    await expect(harness.service.embedOne("a")).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    expect(harness.embed).toHaveBeenCalledOnce();
    expect(harness.upsert).toHaveBeenCalledWith({ uid: "a", type: "domain", embedding: [1, 0, 0], sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(harness.refreshNode).toHaveBeenCalledWith("a", "domain", [1, 0, 0]);
    expect(harness.rebuildFromIndex).not.toHaveBeenCalled();
  });

  it("补齐缺失向量后为每个新增节点刷新重复关系，不触发全库重算", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
    });

    await expect(harness.service.embedMissing()).resolves.toEqual(
      ok({ eligible: 2, indexed: 2, skipped: 0, failed: 0, status: { eligible: 2, indexed: 2, missing: 0, missingNotes: [] } }),
    );

    expect(harness.refreshNode.mock.calls).toEqual([
      ["a", "domain", [1, 0, 0]],
      ["b", "domain", [1, 0, 0]],
    ]);
    expect(harness.rebuildFromIndex).not.toHaveBeenCalled();
  });

  it("关闭重复检测时补齐缺失向量不会刷新重复关系", async () => {
    const harness = createHarness({ "notes/a.md": note("a", "Alpha") });
    const settings = harness.getSettings();
    settings.enableDuplicateDetection = false;
    harness.setSettings(settings);

    await expect(harness.service.embedMissing()).resolves.toEqual(
      ok({ eligible: 1, indexed: 1, skipped: 0, failed: 0, status: { eligible: 1, indexed: 1, missing: 0, missingNotes: [] } }),
    );

    expect(harness.refreshNode).not.toHaveBeenCalled();
  });

  it("补齐缺失向量期间嵌入配置变化时中止且不写入新配置向量", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
    });
    harness.embed.mockImplementation(async () => {
      const changed = harness.getSettings();
      changed.taskModels.index.model = "other-model";
      harness.setSettings(changed);
      return ok({ embedding: [1, 0, 0] });
    });

    const result = await harness.service.embedMissing();

    expect(result).toMatchObject({ ok: false, error: { code: "E320_TASK_CONFLICT" } });
    expect(harness.upsert).not.toHaveBeenCalled();
  });

  it("重建时沿用正文未变笔记的已存向量，只为改过的笔记发出嵌入请求", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
    });
    await harness.service.rebuild();
    expect(harness.embed).toHaveBeenCalledTimes(2);
    const storedA = harness.stored.get("a")!.embedding;
    harness.contents["notes/b.md"] = note("b", "Beta changed");
    harness.embed.mockClear();
    harness.embed.mockResolvedValueOnce(ok({ embedding: [0, 1, 0], tokensUsed: 1 }));

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({ ok: true, value: { indexed: 2, reused: 1 } });
    expect(harness.embed).toHaveBeenCalledOnce();
    expect(harness.embed.mock.calls[0][0].input).toContain("Beta changed");
    const committed = harness.replaceAll.mock.calls[1][0] as VectorEntry[];
    expect(committed.find((entry) => entry.uid === "a")?.embedding).toBe(storedA);
    expect(committed.find((entry) => entry.uid === "b")?.embedding).toEqual([0, 1, 0]);
  });

  it("重建在无法读取可沿用向量时退回为全部重新嵌入", async () => {
    const harness = createHarness({ "notes/a.md": note("a", "Alpha") });
    await harness.service.rebuild();
    harness.embed.mockClear();
    harness.findReusableEmbeddings.mockResolvedValueOnce(err("E310_INVALID_STATE", "向量索引未加载"));

    const result = await harness.service.rebuild();

    expect(result).toMatchObject({ ok: true, value: { indexed: 1, reused: 0 } });
    expect(harness.embed).toHaveBeenCalledOnce();
  });

  it("单篇刷新遇到正文未变的笔记时沿用已存向量，不计费也不重写，但仍刷新重复关系", async () => {
    const harness = createHarness({ "notes/a.md": note("a", "Alpha") });
    await harness.service.embedOne("a");
    harness.embed.mockClear();
    harness.upsert.mockClear();
    harness.refreshNode.mockClear();

    await expect(harness.service.embedOne("a")).resolves.toEqual(ok({ indexed: 1, failed: 0 }));

    expect(harness.embed).not.toHaveBeenCalled();
    expect(harness.upsert).not.toHaveBeenCalled();
    expect(harness.refreshNode).toHaveBeenCalledWith("a", "domain", [1, 0, 0]);

    harness.contents["notes/a.md"] = note("a", "Alpha changed");
    await expect(harness.service.embedOne("a")).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    expect(harness.embed).toHaveBeenCalledOnce();
    expect(harness.upsert).toHaveBeenCalledOnce();
  });

  it("补齐缺失向量返回仍缺向量的笔记，供设置页刷新列表而不必重扫", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
    });
    harness.embed.mockResolvedValueOnce(err("E204_PROVIDER_ERROR", "offline"));

    const result = await harness.service.embedMissing();

    expect(result).toEqual(ok({
      eligible: 2,
      indexed: 1,
      skipped: 0,
      failed: 1,
      status: {
        eligible: 2,
        indexed: 1,
        missing: 1,
        missingNotes: [{ cruid: "a", name: "a", path: "notes/a.md", type: "domain", status: "draft" }],
      },
    }));
    await expect(harness.service.scanStatus()).resolves.toEqual(ok(result.ok ? result.value.status : undefined));
  });

  it("单篇向量化只读取目标笔记文件而不扫描全库", async () => {
    const harness = createHarness({
      "notes/a.md": note("a", "Alpha"),
      "notes/b.md": note("b", "Beta"),
      "notes/c.md": note("c", "Gamma"),
    });

    await expect(harness.service.embedOne("b")).resolves.toEqual(ok({ indexed: 1, failed: 0 }));

    expect(harness.cachedRead).toHaveBeenCalledTimes(1);
    expect(harness.cachedRead).toHaveBeenCalledWith(
      expect.objectContaining({ path: "notes/b.md" }),
    );
    expect(harness.upsert).toHaveBeenCalledWith({ uid: "b", type: "domain", embedding: [1, 0, 0], sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });
});


describe("overlapping embeddings", () => {
  it("queues notes that finish while a slow embedding is still running", async () => {
    const h = createHarness({ "notes/a.md": note("a"), "notes/b.md": note("b"), "notes/c.md": note("c") });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.embed.mockImplementationOnce(async () => { await gate; return ok({ embedding: [1, 0, 0] }); });

    const first = h.service.embedOne("a");
    await vi.waitFor(() => expect(h.embed).toHaveBeenCalledOnce());
    const waiting = [h.service.embedOne("b"), h.service.embedOne("c"), h.service.embedMissing()] as const;
    release();

    await expect(first).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    await expect(waiting[0]).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    await expect(waiting[1]).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    // 前面排队的笔记都已有向量，补齐不再重复请求。
    await expect(waiting[2]).resolves.toMatchObject({ ok: true, value: { indexed: 0, skipped: 3, failed: 0 } });
    expect(h.embed).toHaveBeenCalledTimes(3);
  });

  it("drops queued notes when the plugin unloads", async () => {
    const h = createHarness({ "notes/a.md": note("a"), "notes/b.md": note("b") });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.embed.mockImplementationOnce(async () => { await gate; return ok({ embedding: [1, 0, 0] }); });
    const first = h.service.embedOne("a");
    await vi.waitFor(() => expect(h.embed).toHaveBeenCalledOnce());
    const queued = h.service.embedOne("b");
    const disposing = h.service.dispose();
    release();
    await disposing;

    await expect(first).resolves.toMatchObject({ ok: false });
    await expect(queued).resolves.toMatchObject({ ok: false, error: { code: "E310_INVALID_STATE" } });
    expect(h.embed).toHaveBeenCalledOnce();
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("single-note vector success is independent of duplicate refresh", () => {
  it.each(["error-result", "exception"])("does not report an already written vector missing after %s", async (failure) => {
    const harness = createHarness({ "notes/a.md": note("a", "Alpha") });
    if (failure === "exception") harness.refreshNode.mockRejectedValue(new Error("duplicate storage unavailable"));
    else harness.refreshNode.mockResolvedValue(err("E303_DISK_FULL", "duplicate storage full"));

    await expect(harness.service.embedOne("a")).resolves.toEqual(ok({ indexed: 1, failed: 0 }));
    expect(harness.embed).toHaveBeenCalledOnce();
    expect(harness.upsert).toHaveBeenCalledOnce();
    expect(harness.indexed.has("a")).toBe(true);
  });
});

describe('audit semantic index lifecycle', () => {
  it('cancel must prevent a late targeted embedOne response from committing', async () => {
    const h = createHarness({'notes/a.md':note('a')});
    let resolve!: (value: Result<EmbedResponse>) => void;
    h.embed.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const pending = h.service.embedOne('a');
    await vi.waitFor(() => expect(h.embed).toHaveBeenCalledOnce());
    h.service.cancel();
    expect(h.embed.mock.calls[0][1]?.aborted).toBe(true);
    resolve(ok({embedding:[1,0,0]}));
    const result = await pending;
    expect(h.upsert).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });
  it('turning semantic indexing off during embedMissing must stop later calls and writes', async () => {
    const h = createHarness({'notes/a.md':note('a'), 'notes/b.md':note('b')});
    h.embed.mockImplementationOnce(async () => {
      const changed = h.getSettings(); changed.enableSemanticIndexing = false; h.setSettings(changed);
      return ok({embedding:[1,0,0]});
    });
    await h.service.embedMissing();
    expect(h.embed).toHaveBeenCalledTimes(1);
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it('disabling the active embedding provider prevents a late write and later calls', async () => {
    const h = createHarness({ 'notes/a.md': note('a'), 'notes/b.md': note('b') });
    h.embed.mockImplementationOnce(async () => {
      const changed = h.getSettings(); changed.providers.embedding.enabled = false; h.setSettings(changed);
      return ok({ embedding: [1, 0, 0] });
    });
    expect(await h.service.embedMissing()).toMatchObject({ ok: false, error: { code: 'E320_TASK_CONFLICT' } });
    expect(h.embed).toHaveBeenCalledOnce(); expect(h.upsert).not.toHaveBeenCalled();
  });
  it('routine note edits retain the vector until an explicit single-note update', async () => {
    const h = createHarness({'notes/a.md':note('a')});
    await h.service.embedOne('a');
    const firstHash = h.upsert.mock.calls[0][0].sourceHash;
    h.contents['notes/a.md'] += '\nSmall reading edit';
    const scanned = await h.service.scanStatus();
    expect(scanned).toMatchObject({ok:true,value:{missing:0,indexed:1}});
    await h.service.embedMissing();
    expect(h.embed).toHaveBeenCalledTimes(1);
    await h.service.embedOne('a');
    expect(h.embed).toHaveBeenCalledTimes(2);
    expect(h.upsert.mock.calls[1][0].sourceHash).not.toBe(firstHash);
  });
  it('duplicate refresh exception in embedMissing must not abort remaining notes after a durable vector', async () => {
    const h = createHarness({'notes/a.md':note('a'), 'notes/b.md':note('b')});
    h.refreshNode.mockRejectedValueOnce(new Error('duplicate storage unavailable'));
    await expect(h.service.embedMissing()).resolves.toMatchObject({ok:true,value:{indexed:2}});
    expect(h.upsert).toHaveBeenCalledTimes(2);
  });
});

describe('audit rebuild commit boundary',()=>{
  it('cancellation from committing progress must be checked before replacing old vectors', async()=>{
    const h=createHarness({'notes/a.md':note('a')});
    const result=await h.service.rebuild(p=>{if(p.phase==='committing'&&p.completed===0)h.service.cancel();});
    expect(h.replaceAll).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('uses embedBatch when supported and silently falls back to single embed on batch protocol rejection', async () => {
    const contents: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) contents[`notes/n${i}.md`] = note(`n${i}`);
    const h = createHarness(contents);
    const embedBatch = vi.fn(async (req: { inputs: string[] }) => ok({
      embeddings: req.inputs.map((_, idx) => [idx + 1, 0, 0]),
      tokensUsed: req.inputs.length,
    }));
    (h.service as unknown as { deps: { providerManager: { embedBatch?: typeof embedBatch } } }).deps.providerManager.embedBatch = embedBatch;
    const batchOk = await h.service.rebuild();
    expect(batchOk).toMatchObject({ ok: true, value: { indexed: 20, reused: 0, skipped: 0 } });
    // 20 篇按每批 16 篇应仅发出 2 次批量嵌入请求，不调用单条 embed。
    expect(embedBatch).toHaveBeenCalledTimes(2);
    expect(h.embed).not.toHaveBeenCalled();

    // 模拟不兼容数组输入的中转返回 E205：自动静默降级为单条嵌入，且后续批次不再重复试探批量接口。
    const h2 = createHarness(contents);
    const rejectBatch = vi.fn(async () => err('E205_PROVIDER_REQUEST_INVALID', 'batch array unsupported'));
    (h2.service as unknown as { deps: { providerManager: { embedBatch?: typeof rejectBatch } } }).deps.providerManager.embedBatch = rejectBatch;
    const fallbackOk = await h2.service.rebuild();
    expect(fallbackOk).toMatchObject({ ok: true, value: { indexed: 20, reused: 0, skipped: 0 } });
    expect(rejectBatch).toHaveBeenCalledTimes(1);
    expect(h2.embed).toHaveBeenCalledTimes(20);
  });
});
