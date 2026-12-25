/**
 * PluginRuntime 端到端装配与 v1 数据兼容迁移集成测试
 */

import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TFile, type App, type Plugin } from "obsidian";
import { noticeMessages } from "../__mocks__/obsidian";
import { PluginRuntime } from "./runtime";
import { SettingsStore } from "./storage";
import { ok } from "./shared/utils";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cr-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

function createMockApp(baseDir: string, files: Map<string, string>, meta: Map<string, Record<string, unknown>>): App {
  const fileObjs = new Map<string, TFile>();
  for (const p of files.keys()) {
    const f = new TFile();
    f.path = p;
    f.name = path.basename(p);
    f.basename = path.basename(p, ".md");
    f.extension = "md";
    fileObjs.set(p, f);
  }

  return {
    vault: {
      adapter: { getBasePath: () => baseDir },
      getMarkdownFiles: () => Array.from(fileObjs.values()),
      getFiles: () => Array.from(fileObjs.values()),
      getAbstractFileByPath: (p: string) => fileObjs.get(p) ?? null,
      read: async (f: TFile) => files.get(f.path) ?? "",
      cachedRead: async (f: TFile) => files.get(f.path) ?? "",
      modify: async (f: TFile, content: string) => { files.set(f.path, content); },
      process: async (f: TFile, fn: (data: string) => string) => {
        const next = fn(files.get(f.path) ?? "");
        files.set(f.path, next);
        return next;
      },
      on: () => ({}),
      offref: () => {},
    },
    metadataCache: {
      unresolvedLinks: {
        "C-知识库/1-领域/物理学 (Physics).md": {
          "C-知识库/1-领域/力学 (Mechanics)": 3,
        },
      },
      getFileCache: (f: TFile) => {
        const fm = meta.get(f.path);
        return fm ? { frontmatter: fm } : null;
      },
      getFirstLinkpathDest: () => null,
      on: () => ({}),
      offref: () => {},
    },
    workspace: {
      getActiveFile: () => null,
      on: () => ({}),
      offref: () => {},
    },
    fileManager: {
      processFrontMatter: async () => {},
      trashFile: async () => {},
    },
  } as unknown as App;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true });
  }
});

describe("PluginRuntime v1 compatibility & startup", () => {
  it("loads v1 data.json, migrates v1 JSON vectors to vectors.bin, loads v1 duplicates & queue safely, and scans redlinks", async () => {
    const tempRoot = await makeTempDir();
    const pluginDir = path.join(tempRoot, "plugin");
    const dataDir = path.join(pluginDir, "data");
    const legacyVecDir = path.join(dataDir, "vectors", "domain");
    await mkdir(legacyVecDir, { recursive: true });

    // 复制真实仓库的 prompts 目录链接或最小模板校验：这里使用真实仓库路径作为 prompts 源
    const repoRoot = path.resolve(import.meta.dirname, "..");

    // 1. 写入 v1 向量索引与旧 JSON 向量文件
    const uidA = "11111111-1111-4111-8111-111111111111";
    const uidB = "22222222-2222-4222-8222-222222222222";
    await writeFile(
      path.join(dataDir, "vectors", "index.json"),
      JSON.stringify({
        version: "1.0.0",
        embeddingProfile: JSON.stringify({
          providerId: "embed-qwen3",
          endpoint: "https://api.mengde.me/v1",
          apiFormat: "openai-embeddings",
          model: "group/qwen3-embedding-4b",
        }),
        embeddingModel: "group/qwen3-embedding-4b",
        dimensions: 4,
        concepts: {
          [uidA]: { type: "domain", sourceHash: "hash-a" },
          [uidB]: { type: "domain", sourceHash: "hash-b" },
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(legacyVecDir, `${uidA}.json`),
      JSON.stringify({
        id: uidA,
        type: "domain",
        embedding: [1, 0, 0, 0],
        metadata: { createdAt: 1000, updatedAt: 2000, embeddingModel: "group/qwen3-embedding-4b", dimensions: 4, sourceHash: "hash-a" },
      }),
      "utf8",
    );
    await writeFile(
      path.join(legacyVecDir, `${uidB}.json`),
      JSON.stringify({
        id: uidB,
        type: "domain",
        embedding: [0.99, 0.14, 0, 0],
        metadata: { createdAt: 1000, updatedAt: 2000, embeddingModel: "group/qwen3-embedding-4b", dimensions: 4, sourceHash: "hash-b" },
      }),
      "utf8",
    );

    // 2. 写入 v1 duplicate-pairs.json
    await writeFile(
      path.join(dataDir, "duplicate-pairs.json"),
      JSON.stringify({
        version: "1.0.0",
        pairs: [{ id: `${uidA}--${uidB}`, nodeIdA: uidA, nodeIdB: uidB, type: "domain", similarity: 0.99, status: "pending" }],
      }),
      "utf8",
    );

    // 3. 写入 v1 queue-state.json（含一条崩溃前处于 running 的任务，应恢复为 interrupted 且不自动重发）
    await writeFile(
      path.join(dataDir, "queue-state.json"),
      JSON.stringify({
        version: "1.0.0",
        paused: false,
        nextQueueOrder: 2,
        tasks: [
          {
            id: "task-old-1",
            workflowId: "wf-old-1",
            nodeId: uidA,
            stageId: "verify",
            state: "running",
            queueOrder: 1,
            noteTitle: "物理学 (Physics)",
            filePath: "C-知识库/1-领域/物理学 (Physics).md",
            conceptType: "domain",
            createdAt: 1000,
            updatedAt: 2000,
            attempt: 1,
          },
        ],
      }),
      "utf8",
    );

    // 4. 构造 v1 data.json 风格的 SettingsStore
    const v1DataJson = {
      directoryScheme: {
        domain: "C-知识库/1-领域",
        issue: "C-知识库/2-议题",
        theory: "C-知识库/3-理论",
        entity: "C-知识库/4-实体",
        mechanism: "C-知识库/5-机制",
      },
      cardsSourceRoot: "C-知识库",
      cardsTargetRoot: "D-习题库",
      defaultProviderId: "google-search",
      providers: {
        "google-search": {
          apiKey: "secret-key-123456",
          baseUrl: "https://api.mengde.me",
          apiFormat: "gemini-generative-language",
          embeddingApiFormat: "disabled",
          defaultChatModel: "google-gemini-4-neon",
          defaultEmbedModel: "",
          enabled: true,
          capabilities: { reasoning: true, nativeWebSearch: true },
          parameters: { thinkingLevel: "high" },
        },
        "embed-qwen3": {
          apiKey: "embed-secret-999999",
          baseUrl: "https://api.mengde.me/v1",
          apiFormat: "disabled",
          embeddingApiFormat: "openai-embeddings",
          defaultChatModel: "",
          defaultEmbedModel: "group/qwen3-embedding-4b",
          enabled: true,
        },
      },
      taskModels: {
        define: { providerId: "google-search", model: "" },
        tag: { providerId: "google-search", model: "" },
        write: { providerId: "google-search", model: "" },
        index: { providerId: "embed-qwen3", model: "" },
        verify: { providerId: "google-search", model: "" },
        merge: { providerId: "google-search", model: "" },
        cards: { providerId: "google-search", model: "" },
      },
      customUserFieldFromV1: "keep-me",
    };

    const mockPlugin = {
      loadData: async () => v1DataJson,
      saveData: vi.fn(async () => {}),
    } as unknown as Plugin;

    const settingsStore = new SettingsStore(mockPlugin);
    const loaded = await settingsStore.loadSettings();
    expect(loaded.ok).toBe(true);
    expect(settingsStore.getSettings().customUserFieldFromV1).toBe("keep-me");

    const files = new Map<string, string>([
      ["C-知识库/1-领域/物理学 (Physics).md", `---\ncruid: "${uidA}"\ntype: domain\nname: "物理学 (Physics)"\nstatus: draft\ncreated: "2026-12-23 00:00:00"\nupdated: "2026-12-23 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n# 物理学\n`],
      ["C-知识库/1-领域/物理 (Physics).md", `---\ncruid: "${uidB}"\ntype: domain\nname: "物理 (Physics)"\nstatus: draft\ncreated: "2026-12-23 00:00:00"\nupdated: "2026-12-23 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n# 物理\n`],
    ]);
    const meta = new Map<string, Record<string, unknown>>([
      ["C-知识库/1-领域/物理学 (Physics).md", { cruid: uidA, type: "domain", name: "物理学 (Physics)", status: "draft", created: "2026-12-23 00:00:00", updated: "2026-12-23 00:00:00", aliases: [], tags: [], parents: [] }],
      ["C-知识库/1-领域/物理 (Physics).md", { cruid: uidB, type: "domain", name: "物理 (Physics)", status: "draft", created: "2026-12-23 00:00:00", updated: "2026-12-23 00:00:00", aliases: [], tags: [], parents: [] }],
    ]);

    const app = createMockApp(tempRoot, files, meta);
    const runtime = new PluginRuntime(app, pluginDir, settingsStore, {
      onResetRequest: async () => ok({ backupPath: "" }),
      onOpenSettings: () => {},
    });

    // 指向仓库真实 26 个提示词模板验证预加载
    (runtime.promptService as unknown as { promptsDir: string }).promptsDir = path.join(repoRoot, "prompts");

    await runtime.start();
    try {
      expect(runtime.isReady).toBe(true);

      // 1. 验证 v1 向量已自动迁移到 vectors.bin + vectors-meta.json，且修改无关设置不清空向量（P0 #1 回归）
      expect(runtime.vectorStore.getEntryCount()).toBe(2);
      const binStat = await stat(path.join(dataDir, "vectors.bin"));
      expect(binStat.size).toBe(2 * 4 * 4); // 2 entries * 4 dims * 4 bytes (Float32)

      await settingsStore.updateSettings({ logLevel: "debug" });
      await new Promise((r) => setTimeout(r, 20));
      expect(runtime.vectorStore.getEntryCount()).toBe(2);

      // 1b. 验证删除 Provider 不会复活（P1 #4 回归）
      const cur = settingsStore.getSettings();
      const nextProviders = { ...cur.providers };
      delete nextProviders["google-search"];
      const nextTaskModels = { ...cur.taskModels };
      for (const k of Object.keys(nextTaskModels) as Array<keyof typeof nextTaskModels>) {
        if (nextTaskModels[k].providerId === "google-search") {
          nextTaskModels[k] = { ...nextTaskModels[k], providerId: "" };
        }
      }
      const delRes = await settingsStore.updateSettings({
        providers: nextProviders,
        defaultProviderId: "",
        taskModels: nextTaskModels,
      });
      expect(delRes.ok).toBe(true);
      expect(settingsStore.getSettings().providers["google-search"]).toBeUndefined();

      // 2. 验证 v1 duplicate-pairs.json 正常加载
      const wb = runtime.createWorkbenchPort();
      const dups = wb.getPendingDuplicates();
      expect(dups).toHaveLength(1);
      expect(dups[0].pair.id).toBe(`${uidA}--${uidB}`);

      // 3. 验证 v1 queue-state.json 中 running 任务恢复为 interrupted
      const snap = wb.getQueueSnapshot();
      expect(snap.tasks).toHaveLength(1);
      expect(snap.tasks[0].state).toBe("interrupted");
      expect(snap.tasks[0].error?.kind).toBe("uncertain");

      // 4. 验证红链扫描与公开设置脱敏
      const redlinks = wb.getRedlinks();
      expect(redlinks).toHaveLength(1);
      expect(redlinks[0].displayName).toBe("力学 (Mechanics)");
      expect(redlinks[0].inferredType).toBe("domain");

      const sp = runtime.createSettingsPort();
      const pub = sp.exportPublicSettings() as { providers: Record<string, { apiKey: string }> };
      expect(pub.providers["embed-qwen3"].apiKey).toBe("");

      // 5. 验证维护诊断报告能看见待清理的旧向量文件
      const maint = await sp.scanVectorMaintenance();
      expect(maint.ok).toBe(true);
      if (maint.ok) {
        expect(maint.value.indexedEntries).toBe(2);
        expect(maint.value.legacyFilesPendingMigration).toBeGreaterThanOrEqual(2);
      }

      // 6. 合并稿完成后发出一次通知；重新生成后读到的是新稿而不是缓存的旧稿
      await settingsStore.updateSettings({
        providers: cur.providers,
        defaultProviderId: cur.defaultProviderId,
        taskModels: cur.taskModels,
      });
      const pairId = `${uidA}--${uidB}`;
      let draftBody = "第一稿";
      runtime.queue.registerExecutor("merge", async () => {
        const draftsDir = path.join(dataDir, "merge-drafts");
        await mkdir(draftsDir, { recursive: true });
        await writeFile(
          path.join(draftsDir, `${pairId}.json`),
          JSON.stringify({
            pairId, canonicalNodeId: uidA, redundantNodeId: uidB, canonicalContentHash: "a", redundantContentHash: "b",
            body: draftBody, name: "物理学 (Physics)", aliases: [], tags: [], parents: [], sourceUids: [], conflicts: [],
          }),
          "utf8",
        );
        return ok(undefined);
      });
      noticeMessages.length = 0;
      const readyNotices = () => noticeMessages.filter((item) => item.message.includes("合并稿已生成"));
      expect((await wb.startMergeDraft(pairId, uidA)).ok).toBe(true);
      await vi.waitFor(() => expect(readyNotices()).toHaveLength(1));
      expect(wb.getMergeDraft(pairId).preview?.draft.body).toBe("第一稿");

      draftBody = "第二稿";
      expect((await wb.startMergeDraft(pairId, uidA)).ok).toBe(true);
      await vi.waitFor(() => expect(readyNotices()).toHaveLength(2));
      expect(wb.getMergeDraft(pairId).preview?.draft.body).toBe("第二稿");
    } finally {
      await runtime.dispose();
    }
  });

  it("refuses overwriting corrupt data.json on subsequent updateSettings (P1 #5 regression)", async () => {
    const saveSpy = vi.fn(async () => {});
    const mockPlugin = {
      loadData: async () => undefined,
      saveData: saveSpy,
    } as unknown as Plugin;
    const store = new SettingsStore(mockPlugin);
    const loaded = await store.loadSettings();
    expect(loaded.ok).toBe(false);

    const updated = await store.updateSettings({ logLevel: "debug" });
    expect(updated.ok).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();
  });
});
