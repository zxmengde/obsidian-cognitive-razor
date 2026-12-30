import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, normalizePath, parseYaml } from "obsidian";
import type { App, Vault } from "obsidian";
import { DEFAULT_DIRECTORY_SCHEME, createDefaultSettings } from "../shared/types";
import type { ConfirmedConcept, PluginSettings } from "../shared/types";
import {
  VERIFY_END,
  VERIFY_START,
  classifyDuplicatePair,
  isResidualDomainBucket,
  normalizeAliases,
  normalizeTags,
  recommendCanonicalNode,
  sanitizeFileName,
  stripConceptNameMarkup,
} from "../shared/utils";
import {
  DuplicateStore,
  Logger,
  NotesStore,
  SettingsStore,
  VectorStore,
  backupAndResetData,
  canonicalPairId,
  createAncestorLookup,
  createDuplicateHierarchySnapshot,
} from "./index";

async function makeTempDir(prefix = "cr-storage-test-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeTFile(filePath: string): TFile {
  const normalized = normalizePath(filePath);
  const file = new TFile();
  file.path = normalized;
  file.name = normalized.split("/").pop() ?? normalized;
  file.basename = file.name.replace(/\.md$/i, "");
  file.extension = file.name.includes(".") ? file.name.split(".").pop() ?? "" : "";
  return file;
}

interface MockVaultBundle {
  app: App;
  files: Map<string, { file: TFile; content: string }>;
  folders: Set<string>;
  frontmatterCache: Map<string, Record<string, unknown>>;
  emitMetaChanged: (file: TFile) => void;
  emitRename: (file: TFile, oldPath: string) => void;
  emitDelete: (file: TFile) => void;
  trashedPaths: string[];
}

function createMockApp(options?: { withProcessFrontMatter?: boolean; withTrashFile?: boolean }): MockVaultBundle {
  const files = new Map<string, { file: TFile; content: string }>();
  const folders = new Set<string>();
  const frontmatterCache = new Map<string, Record<string, unknown>>();
  const trashedPaths: string[] = [];

  const metaListeners = new Set<(file: TFile) => void>();
  const renameListeners = new Set<(file: TFile, oldPath: string) => void>();
  const deleteListeners = new Set<(file: TFile) => void>();

  const updateCacheFromContent = (file: TFile, content: string) => {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) {
      frontmatterCache.delete(file.path);
      return;
    }
    const parsed = parseYaml(match[1]);
    if (parsed && typeof parsed === "object") {
      frontmatterCache.set(file.path, { ...parsed });
    }
  };

  const vault = {
    getMarkdownFiles: () => Array.from(files.values()).map((entry) => entry.file),
    getAbstractFileByPath: (targetPath: string) => {
      const normalized = normalizePath(targetPath);
      const entry = files.get(normalized);
      if (entry) return entry.file;
      if (folders.has(normalized)) return { path: normalized, name: normalized.split("/").pop() ?? normalized };
      return null;
    },
    cachedRead: async (file: TFile) => {
      const entry = files.get(normalizePath(file.path));
      if (!entry) throw new Error(`ENOENT: ${file.path}`);
      return entry.content;
    },
    create: async (targetPath: string, content: string) => {
      const normalized = normalizePath(targetPath);
      if (files.has(normalized)) throw new Error(`File already exists: ${normalized}`);
      const file = makeTFile(normalized);
      files.set(normalized, { file, content });
      updateCacheFromContent(file, content);
      return file;
    },
    createFolder: async (targetPath: string) => {
      folders.add(normalizePath(targetPath));
    },
    process: async (file: TFile, updater: (current: string) => string) => {
      const normalized = normalizePath(file.path);
      const entry = files.get(normalized);
      if (!entry) throw new Error(`ENOENT: ${normalized}`);
      const next = updater(entry.content);
      entry.content = next;
      updateCacheFromContent(entry.file, next);
      return next;
    },
    trash: async (file: TFile) => {
      const normalized = normalizePath(file.path);
      trashedPaths.push(normalized);
      files.delete(normalized);
      frontmatterCache.delete(normalized);
    },
    adapter: {
      mkdir: async (targetPath: string) => {
        folders.add(normalizePath(targetPath));
      },
    },
    on: (event: string, cb: (...args: unknown[]) => void) => {
      if (event === "rename") renameListeners.add(cb as (file: TFile, oldPath: string) => void);
      if (event === "delete") deleteListeners.add(cb as (file: TFile) => void);
      return { event, cb };
    },
    offref: (ref: { event: string; cb: (...args: unknown[]) => void }) => {
      if (ref.event === "rename") renameListeners.delete(ref.cb as (file: TFile, oldPath: string) => void);
      if (ref.event === "delete") deleteListeners.delete(ref.cb as (file: TFile) => void);
    },
  };

  const metadataCache = {
    getFileCache: (file: TFile) => {
      const normalized = normalizePath(file.path);
      const fm = frontmatterCache.get(normalized);
      const content = files.get(normalized)?.content ?? "";
      const headings: Array<{ level: number; heading: string; position: { start: { line: number } } }> = [];
      const links: Array<{ link: string; original: string; position: { start: { line: number } } }> = [];
      const lines = content.split(/\r?\n/);
      let inFm = lines[0] === "---";
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i > 0 && inFm && line.trim() === "---") {
          inFm = false;
          continue;
        }
        if (inFm) continue;
        const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
        if (h) headings.push({ level: h[1].length, heading: h[2], position: { start: { line: i } } });
        for (const m of line.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
          links.push({ link: m[1].trim(), original: m[0], position: { start: { line: i } } });
        }
      }
      return fm || headings.length || links.length
        ? { ...(fm ? { frontmatter: fm } : {}), ...(headings.length ? { headings } : {}), ...(links.length ? { links } : {}) }
        : null;
    },
    getFirstLinkpathDest: (linkpath: string) => {
      const clean = linkpath.replace(/\.md$/i, "");
      for (const entry of files.values()) {
        if (entry.file.path === linkpath || entry.file.path === `${clean}.md` || entry.file.basename === clean) {
          return entry.file;
        }
      }
      return null;
    },
    on: (event: string, cb: (file: TFile) => void) => {
      if (event === "changed") metaListeners.add(cb);
      return { event, cb };
    },
    offref: (ref: { event: string; cb: (file: TFile) => void }) => {
      if (ref.event === "changed") metaListeners.delete(ref.cb);
    },
  };

  const fileManager: Record<string, unknown> = {};
  if (options?.withProcessFrontMatter) {
    fileManager.processFrontMatter = async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
      const normalized = normalizePath(file.path);
      const entry = files.get(normalized);
      if (!entry) throw new Error(`ENOENT: ${normalized}`);
      const fm = { ...(frontmatterCache.get(normalized) ?? {}) };
      fn(fm);
      frontmatterCache.set(normalized, fm);
      const bodyMatch = entry.content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/);
      const body = bodyMatch ? bodyMatch[1] : "";
      const yaml = Object.entries(fm)
        .map(([k, v]) => (Array.isArray(v) ? `${k}: ${JSON.stringify(v)}` : `${k}: ${JSON.stringify(v)}`))
        .join("\n");
      entry.content = `---\n${yaml}\n---\n${body}`;
    };
  }
  if (options?.withTrashFile) {
    fileManager.trashFile = async (file: TFile) => {
      const normalized = normalizePath(file.path);
      trashedPaths.push(normalized);
      files.delete(normalized);
      frontmatterCache.delete(normalized);
    };
  }

  return {
    app: { vault, metadataCache, fileManager } as unknown as App,
    files,
    folders,
    frontmatterCache,
    trashedPaths,
    emitMetaChanged: (file: TFile) => {
      for (const cb of metaListeners) cb(file);
    },
    emitRename: (file: TFile, oldPath: string) => {
      for (const cb of renameListeners) cb(file, oldPath);
    },
    emitDelete: (file: TFile) => {
      for (const cb of deleteListeners) cb(file);
    },
  };
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

describe("alias & tag normalization", () => {
  it("dedupes aliases case-insensitively and keeps distinct Chinese forms", () => {
    expect(normalizeAliases([" Nagelian reduction ", "Nagelian Reduction", "", "内格尔", "內格爾"]))
      .toEqual(["Nagelian reduction", "内格尔", "內格爾"]);
    expect(normalizeAliases(undefined)).toEqual([]);
  });

  it("cleans tags and dedupes style variants while keeping hierarchy", () => {
    expect(normalizeTags([
      "#PhilosophyOfScience", "philosophy-of-science", "Ernest_Nagel", "Ernest-Nagel",
      "two words", "2024", "1/2-3", "a/b", "ab", "#",
    ])).toEqual(["PhilosophyOfScience", "Ernest_Nagel", "a/b", "ab"]);
  });
});

describe("Logger", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDir();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("writes structured JSONL, filters log levels, sanitizes secrets, and rotates above maxBytes", async () => {
    const logger = new Logger(tmpDir, { level: "info", maxBytes: 400, flushDelayMs: 5 });
    logger.debug("Test", "should be filtered out");
    logger.info("Auth", "Connecting with Bearer sk-1234567890abcdef123456", {
      apiKey: "secret-key-value",
      nested: { authorization: "Basic abc", token: "tok-xyz", endpoint: "https://user:pass@api.example.com/v1?key=123" },
      tokensUsed: 42,
      maxTokens: 1000,
    });
    await logger.flush();

    const firstRaw = await fs.readFile(logger.getLogPath(), "utf8");
    const lines = firstRaw.trim().split("\n");
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]) as {
      level: string;
      message: string;
      context: {
        apiKey: string;
        nested: { authorization: string; token: string; endpoint: string };
        tokensUsed: number;
        maxTokens: number;
      };
    };
    expect(record.level).toBe("info");
    expect(record.message).not.toContain("sk-1234567890abcdef123456");
    expect(record.context.apiKey).toBe("[REDACTED]");
    expect(record.context.nested.authorization).toBe("[REDACTED]");
    expect(record.context.nested.token).toBe("[REDACTED]");
    expect(record.context.nested.endpoint).toBe("https://api.example.com/v1");
    expect(record.context.tokensUsed).toBe(42);
    expect(record.context.maxTokens).toBe(1000);

    for (let i = 0; i < 6; i++) {
      logger.warn("Rotate", `payload-${i}-${"x".repeat(120)}`);
    }
    await logger.flush();

    const rotatedRaw = await fs.readFile(`${logger.getLogPath()}.1`, "utf8");
    expect(rotatedRaw.length).toBeGreaterThan(0);
    await logger.dispose();
  });
});

describe("SettingsStore", () => {
  it("loads v1 data.json preserving unknown root and provider fields", async () => {
    const v1Data = {
      ...createDefaultSettings(),
      taskTimeoutMs: 180_000,
      providerTimeoutMs: 60_000,
      unknownRootField: { keep: true, versionHint: "v1-custom" },
      defaultProviderId: "openai",
      providers: {
        openai: {
          apiKey: "sk-live-secret-key",
          baseUrl: "https://api.openai.com/v1/",
          apiFormat: "openai-responses",
          embeddingApiFormat: "openai-embeddings",
          defaultChatModel: "gpt-4.1",
          defaultEmbedModel: "text-embedding-3-small",
          enabled: true,
          capabilities: { reasoning: true },
          parameters: { serviceTier: "flex", maxTokens: 4096 },
          customProviderFlag: "preserve-me",
        },
      },
      taskModels: {
        ...createDefaultSettings().taskModels,
        write: { providerId: "openai", model: "gpt-4.1", parameters: { temperature: null } },
      },
    };

    const saveData = vi.fn(async () => undefined);
    const store = new SettingsStore({
      loadData: async () => v1Data,
      saveData,
    });

    const loaded = await store.loadSettings();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    expect(loaded.value.taskTimeoutMs).toBe(180_000);
    expect(loaded.value.unknownRootField).toEqual({ keep: true, versionHint: "v1-custom" });
    expect(loaded.value.providers.openai.baseUrl).toBe("https://api.openai.com/v1");
    expect(loaded.value.providers.openai.customProviderFlag).toBe("preserve-me");
    expect(loaded.value.taskModels.write.parameters).toEqual({ temperature: null });

    const exported = store.exportPublicSettings() as PluginSettings;
    expect(exported.providers.openai.apiKey).toBe("");
    expect(exported.providers.openai.customProviderFlag).toBe("preserve-me");
    expect(exported.unknownRootField).toEqual({ keep: true, versionHint: "v1-custom" });
    // 导出深拷贝不应污染内存状态。
    expect(store.getSettings().providers.openai.apiKey).toBe("sk-live-secret-key");
  });

  it("returns E303_STORAGE_ERROR on corrupt/unreadable data.json without overwriting disk", async () => {
    const saveData = vi.fn(async () => undefined);
    const storeUndefined = new SettingsStore({
      loadData: async () => undefined,
      saveData,
    });

    const res1 = await storeUndefined.loadSettings();
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error.code).toBe("E303_STORAGE_ERROR");
    expect(saveData).not.toHaveBeenCalled();
    expect(storeUndefined.getSettings().similarityThreshold).toBe(0.72);

    const storeThrow = new SettingsStore({
      loadData: async () => {
        throw new SyntaxError("Unexpected token } in JSON");
      },
      saveData,
    });
    const res2 = await storeThrow.loadSettings();
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error.code).toBe("E303_STORAGE_ERROR");
    expect(saveData).not.toHaveBeenCalled();
  });

  it("serializes concurrent saves cleanly and rejects invalid updates", async () => {
    const savedSnapshots: PluginSettings[] = [];
    const store = new SettingsStore({
      loadData: async () => null,
      saveData: async (data: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        savedSnapshots.push(data as PluginSettings);
      },
    });

    await store.loadSettings();
    const [r1, r2, rBad] = await Promise.all([
      store.updateSettings({ concurrency: 3 }),
      store.updateSettings({ logLevel: "debug" }),
      store.updateSettings({ similarityThreshold: 2.5 }),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(rBad.ok).toBe(false);
    expect(store.getSettings().concurrency).toBe(3);
    expect(store.getSettings().logLevel).toBe("debug");
    expect(savedSnapshots).toHaveLength(2);
    expect(savedSnapshots[1].concurrency).toBe(3);
    expect(savedSnapshots[1].logLevel).toBe("debug");
  });
});

describe("NotesStore", () => {
  it("preserves CRLF and mixed line endings outside a replaced report and during frontmatter updates", async () => {
    const mock = createMockApp({ withProcessFrontMatter: false });
    const store = new NotesStore(mock.app);
    const prefix = "正文一。\r\n\r\n正文二。\n";
    const suffix = "\r\n\r\n附录。\r\n";
    const file = await mock.app.vault.create(
      "核查.md",
      `---\r\nstatus: draft\r\n---\r\n${prefix}${VERIFY_START}\r\n旧报告\r\n${VERIFY_END}${suffix}`,
    );
    const report = "## 事实核查报告\r\n\r\n1. [ ] 待核实";
    const body = `${prefix}${VERIFY_START}\r\n${report}\r\n${VERIFY_END}${suffix}`;
    expect((await store.writeVerifiedReport(file, report)).ok).toBe(true);
    expect(await mock.app.vault.cachedRead(file)).toContain(`---\r\n${body}`);
    expect((await store.markEvergreen(file)).ok).toBe(true);
    expect(await mock.app.vault.cachedRead(file)).toContain(`---\r\n${body}`);
  });

  it("creates seed notes, refuses overwrite, and tracks cruid index updates", async () => {
    const mock = createMockApp({ withProcessFrontMatter: true, withTrashFile: true });
    const store = new NotesStore(mock.app);
    store.start();

    const concept: ConfirmedConcept = {
      type: "theory",
      name: { chinese: "热力学第二定律", english: "Second Law of Thermodynamics" },
      coreDefinition: "孤立系统的熵不会自发减少。",
      source: "define",
      parents: ["物理学", "[[热力学|热学]]"],
    };

    const created = await store.createSeedNote(concept, DEFAULT_DIRECTORY_SCHEME);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { file, frontmatter } = created.value;
    expect(file.path).toBe("C-知识库/3-理论/热力学第二定律 (Second Law of Thermodynamics).md");
    expect(frontmatter.status).toBe("seed");
    expect(frontmatter.parents).toEqual(["[[物理学]]", "[[热力学]]"]);
    expect(store.getFileByCruid(frontmatter.cruid)?.path).toBe(file.path);
    expect(store.getCruidByPath(file.path)).toBe(frontmatter.cruid);

    const overwriteAttempt = await store.createSeedNote(concept, DEFAULT_DIRECTORY_SCHEME);
    expect(overwriteAttempt.ok).toBe(false);
    if (!overwriteAttempt.ok) expect(overwriteAttempt.error.code).toBe("E302_FILE_ALREADY_EXISTS");

    const oldPath = file.path;
    file.path = "C-知识库/3-理论/熵增定律.md";
    mock.emitRename(file, oldPath);
    expect(store.getCruidByPath(file.path)).toBe(frontmatter.cruid);
    expect(store.getCruidByPath(oldPath)).toBeUndefined();

    store.dispose();
  });

  it("handles replaceIfUnchanged CAS, writeVerifiedReport preserving outside edits, and markEvergreen", async () => {
    const mock = createMockApp({ withProcessFrontMatter: false, withTrashFile: false });
    const store = new NotesStore(mock.app);
    store.start();

    const filePath = "C-知识库/1-领域/量子力学 (Quantum Mechanics).md";
    const initial = [
      "---",
      'cruid: "uid-qm-1"',
      "type: domain",
      'name: "量子力学 (Quantum Mechanics)"',
      "status: draft",
      'created: "2026-01-01 00:00:00"',
      'updated: "2026-01-01 00:00:00"',
      "aliases: []",
      "tags: []",
      "parents: []",
      'customAuthor: "mengde"',
      "---",
      "",
      "用户手写开头。",
      "",
      VERIFY_START,
      "## 事实核查报告",
      "旧问题",
      VERIFY_END,
      "",
      "用户手写结尾。",
      "",
    ].join("\n");

    const file = await mock.app.vault.create(filePath, initial);

    expect(await store.replaceIfUnchanged("missing.md", "a", "b")).toBe("missing");
    expect(await store.replaceIfUnchanged(filePath, "stale", "next")).toBe("conflict");
    expect(await store.replaceIfUnchanged(filePath, initial, `${initial}追加`)).toBe("updated");
    // 目标内容已落盘时允许幂等恢复确认。
    expect(await store.replaceIfUnchanged(filePath, initial, `${initial}追加`)).toBe("updated");

    const writeReport = await store.writeVerifiedReport(file, "## 事实核查报告\n\n- [ ] 新问题");
    expect(writeReport.ok).toBe(true);

    const updatedRaw = mock.files.get(filePath)?.content ?? "";
    expect(updatedRaw).toContain("用户手写开头。");
    expect(updatedRaw).toContain("用户手写结尾。");
    expect(updatedRaw).toContain("新问题");
    expect(updatedRaw).not.toContain("旧问题");
    expect(updatedRaw).toContain("customAuthor: mengde");
    expect(updatedRaw).toContain("status: evergreen");

    const note = await store.readNote(file);
    expect(note.ok).toBe(true);
    if (note.ok) expect(note.value.frontmatter.status).toBe("evergreen");

    // 验证 markEvergreen 不触碰正文。
    const beforeMark = mock.files.get(filePath)?.content ?? "";
    const beforeBody = beforeMark.split("---").slice(2).join("---");
    const markRes = await store.markEvergreen(file);
    expect(markRes.ok).toBe(true);
    const afterMark = mock.files.get(filePath)?.content ?? "";
    const afterBody = afterMark.split("---").slice(2).join("---");
    expect(afterBody).toBe(beforeBody);

    // fileManager.trashFile 缺失时回退到 vault.trash。
    const trashed = await store.trashFile(file);
    expect(trashed.ok).toBe(true);
    expect(mock.trashedPaths).toEqual([filePath]);

    store.dispose();
  });
});

describe("VectorStore (binary Float32Array + v1 migration)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDir();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("auto-migrates legacy v1 vectors/index.json and <type>/<uid>.json into Float32Array vectors.bin without deleting originals", async () => {
    const legacyDir = path.join(tmpDir, "data", "vectors");
    const domainDir = path.join(legacyDir, "domain");
    const theoryDir = path.join(legacyDir, "theory");
    await fs.mkdir(domainDir, { recursive: true });
    await fs.mkdir(theoryDir, { recursive: true });

    const vecA = [0.8, 0.6, 0.0, 0.0];
    const vecB = [0.75, 0.65, 0.1, 0.0];
    const vecC = [0.0, 0.0, 1.0, 0.0];

    await fs.writeFile(
      path.join(legacyDir, "index.json"),
      JSON.stringify(
        {
          version: "1.0.0",
          embeddingProfile: "openai|https://api.openai.com/v1|text-embedding-3-small",
          embeddingModel: "text-embedding-3-small",
          dimensions: 4,
          concepts: {
            "uid-a": { type: "domain", sourceHash: "hash-a" },
            "uid-b": { type: "domain", sourceHash: "hash-b" },
            "uid-c": { type: "theory", sourceHash: "hash-c" },
            "uid-missing": { type: "domain" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const writeLegacy = async (type: string, id: string, embedding: number[], sourceHash: string) => {
      await fs.writeFile(
        path.join(legacyDir, type, `${id}.json`),
        JSON.stringify({
          id,
          type,
          embedding,
          metadata: {
            createdAt: 1000,
            updatedAt: 2000,
            embeddingModel: "text-embedding-3-small",
            dimensions: 4,
            sourceHash,
          },
        }),
        "utf8",
      );
    };
    await writeLegacy("domain", "uid-a", vecA, "hash-a");
    await writeLegacy("domain", "uid-b", vecB, "hash-b");
    await writeLegacy("theory", "uid-c", vecC, "hash-c");

    const infoSpy = vi.fn();
    const store = new VectorStore(tmpDir, {
      logger: {
        debug: vi.fn(),
        info: infoSpy,
        warn: vi.fn(),
        error: vi.fn(),
      },
    });

    const loaded = await store.load();
    expect(loaded.ok).toBe(true);
    expect(store.getEntryCount()).toBe(3);
    expect(store.getMeta()?.version).toBe("2.0.0");
    expect(store.getMeta()?.dimensions).toBe(4);
    expect(store.getSourceHash("uid-a")).toBe("hash-a");

    // 确认日志记录了 migratedCount。
    expect(infoSpy).toHaveBeenCalledWith(
      "VectorStore",
      expect.any(String),
      expect.objectContaining({ migratedCount: 3 }),
    );

    // 二进制体积应严格等于 entries * dims * 4 字节。
    const binStat = await fs.stat(path.join(tmpDir, "data", "vectors.bin"));
    expect(binStat.size).toBe(3 * 4 * 4);

    // 原始 v1 文件必须保留不删。
    const legacyFiles = await store.listLegacyVectorFiles();
    expect(legacyFiles).toHaveLength(4);

    // 验证 Float32Array 余弦搜索精度与类型过滤。
    const searchRes = await store.search("domain", vecA, 0.9, "uid-a");
    expect(searchRes.ok).toBe(true);
    if (!searchRes.ok) return;
    expect(searchRes.value).toHaveLength(1);
    expect(searchRes.value[0].uid).toBe("uid-b");
    expect(searchRes.value[0].similarity).toBeCloseTo(cosineSimilarity(vecA, vecB), 5);

    // 显式清理仅删除 legacy 目录，不影响 vectors.bin。
    const cleanup = await store.cleanupLegacyVectorFiles();
    expect(cleanup.ok).toBe(true);
    if (cleanup.ok) expect(cleanup.value).toBe(4);
    expect(await store.listLegacyVectorFiles()).toHaveLength(0);
    expect((await fs.stat(path.join(tmpDir, "data", "vectors.bin"))).size).toBe(48);

    store.dispose();
  });

  it("supports upsert, delete swap-remove, idle cache release with transparent reload, and reconfigure", async () => {
    const store = new VectorStore(tmpDir, {
      profile: "p1",
      model: "m1",
      dimensions: 3,
      idleReleaseMs: 30,
    });
    expect((await store.load()).ok).toBe(true);
    expect((await store.upsert({ uid: "a", type: "entity", embedding: [1, 0, 0], sourceHash: "h1" })).ok).toBe(true);
    expect((await store.upsert({ uid: "b", type: "entity", embedding: [0, 1, 0], sourceHash: "h2" })).ok).toBe(true);
    expect((await store.upsert({ uid: "c", type: "entity", embedding: [0, 0.9, 0.1], sourceHash: "h3" })).ok).toBe(true);

    // 等待闲置释放后验证缓冲已卸载且元数据仍在。
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(store.isBufferLoaded()).toBe(false);
    expect(store.getEntryCount()).toBe(3);

    // 删除中间元素应自动重新加载并正确保持其余元素向量。
    expect((await store.delete("a")).ok).toBe(true);
    expect(store.getEntryCount()).toBe(2);
    const search = await store.search("entity", [0, 1, 0], 0.95);
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.value.map((m) => m.uid)).toEqual(["b", "c"]);
    }

    // 相同配置不清空向量。
    expect((await store.reconfigure("p1", "m1", 3)).ok).toBe(true);
    expect(store.getEntryCount()).toBe(2);

    // 变更模型应清空重置。
    expect((await store.reconfigure("p2", "m2", 4)).ok).toBe(true);
    expect(store.getEntryCount()).toBe(0);
    expect(store.getMeta()?.dimensions).toBe(4);
    expect(store.getMeta()?.embeddingModel).toBe("m2");

    store.dispose();
  });
});

describe("DuplicateStore", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDir();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("loads v1 duplicate-pairs.json, excludes direct and multi-hop ancestors, and preserves dismissed pairs on refresh", async () => {
    const dataDir = path.join(tmpDir, "data");
    await fs.mkdir(dataDir, { recursive: true });

    const grandChildPair = canonicalPairId("grandchild", "root");
    const directPair = canonicalPairId("child", "root");
    const realDupPair = canonicalPairId("alpha", "beta");

    await fs.writeFile(
      path.join(dataDir, "duplicate-pairs.json"),
      JSON.stringify({
        version: "1.0.0",
        pairs: [
          { ...grandChildPair, type: "domain", similarity: 0.93, status: "pending" },
          { ...directPair, type: "domain", similarity: 0.91, status: "pending" },
          { ...realDupPair, type: "domain", similarity: 0.89, status: "dismissed" },
        ],
      }),
      "utf8",
    );

    const mock = createMockApp();
    const rootFile = await mock.app.vault.create(
      "C-知识库/1-领域/root.md",
      '---\ncruid: "root"\ntype: domain\nname: "root"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n',
    );
    const childFile = await mock.app.vault.create(
      "C-知识库/1-领域/child.md",
      '---\ncruid: "child"\ntype: domain\nname: "child"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: ["[[root]]"]\n---\n',
    );
    const grandChildFile = await mock.app.vault.create(
      "C-知识库/1-领域/grandchild.md",
      '---\ncruid: "grandchild"\ntype: domain\nname: "grandchild"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: ["[[child]]"]\n---\n',
    );
    expect(rootFile && childFile && grandChildFile).toBeTruthy();

    const notes = new NotesStore(mock.app);
    notes.start();

    const dupStore = new DuplicateStore(tmpDir, {
      getThreshold: () => 0.85,
      getAncestorIds: createAncestorLookup(mock.app, notes),
    });
    expect((await dupStore.load()).ok).toBe(true);

    // 直系与隔代上下级均应被排除，dismissed 也不出现在 pending。
    expect(dupStore.getPendingPairs()).toEqual([]);

    // 底层记录未被删除，刷新 alpha 时仍须保留 alpha--beta 的 dismissed 状态。
    expect(
      (
        await dupStore.refreshForNode("alpha", "domain", [
          { uid: "beta", similarity: 0.94 },
          { uid: "gamma", similarity: 0.88 },
        ])
      ).ok,
    ).toBe(true);

    expect(dupStore.getPair(realDupPair.id)?.status).toBe("dismissed");
    expect(dupStore.getPendingPairs().map((p) => p.id)).toEqual([canonicalPairId("alpha", "gamma").id]);

    // 解除 parent 链接后，无需重算即可重新成为候选。
    mock.frontmatterCache.set(grandChildFile.path, { ...mock.frontmatterCache.get(grandChildFile.path), parents: [] });
    expect(dupStore.getPendingPairs().map((p) => p.id)).toContain(grandChildPair.id);

    const removed = await dupStore.removePairsByNodeId("alpha");
    expect(removed.ok).toBe(true);
    if (removed.ok) expect(removed.value).toBe(2);

    notes.dispose();
  });

  it("sorts pending pairs by similarity descending, filters body sub-section hierarchy, and recomputes from local vectors preserving dismissed", async () => {
    const mock = createMockApp();
    await mock.app.vault.create(
      "C-知识库/1-领域/心灵哲学.md",
      '---\ncruid: "mind"\ntype: domain\nname: "心灵哲学"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n## 子领域\n- [[心灵形而上学]]：分支\n',
    );
    await mock.app.vault.create(
      "C-知识库/1-领域/心灵形而上学.md",
      '---\ncruid: "mind-meta"\ntype: domain\nname: "心灵形而上学"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n',
    );
    await mock.app.vault.create(
      "C-知识库/1-领域/科学还原.md",
      '---\ncruid: "red"\ntype: domain\nname: "科学还原"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n\n## 边界\n与 [[科学的统一性]] 相邻。\n',
    );
    await mock.app.vault.create(
      "C-知识库/1-领域/科学的统一性.md",
      '---\ncruid: "uni"\ntype: domain\nname: "科学的统一性"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n',
    );
    await mock.app.vault.create(
      "C-知识库/1-领域/忽略对甲.md",
      '---\ncruid: "d1"\ntype: domain\nname: "忽略对甲"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n',
    );
    await mock.app.vault.create(
      "C-知识库/1-领域/忽略对乙.md",
      '---\ncruid: "d2"\ntype: domain\nname: "忽略对乙"\nstatus: draft\ncreated: "2026-01-01 00:00:00"\nupdated: "2026-01-01 00:00:00"\naliases: []\ntags: []\nparents: []\n---\n',
    );

    const notes = new NotesStore(mock.app);
    notes.start();

    let threshold = 0.75;
    const dupStore = new DuplicateStore(tmpDir, {
      getThreshold: () => threshold,
      createHierarchySnapshot: createDuplicateHierarchySnapshot(mock.app, notes),
    });
    expect((await dupStore.load()).ok).toBe(true);

    // 预置一条已忽略对
    await dupStore.refreshForNode("d1", "domain", [{ uid: "d2", similarity: 0.92 }]);
    await dupStore.dismissPair(canonicalPairId("d1", "d2").id);

    // 写入本地向量并全量本地重算
    const vecStore = new VectorStore(tmpDir, { profile: "p", model: "m", dimensions: 3 });
    expect((await vecStore.load()).ok).toBe(true);
    await vecStore.upsert({ uid: "mind", type: "domain", embedding: [1, 0, 0] });
    await vecStore.upsert({ uid: "mind-meta", type: "domain", embedding: [0.99, 0.14, 0] });
    await vecStore.upsert({ uid: "red", type: "domain", embedding: [0, 1, 0] });
    await vecStore.upsert({ uid: "uni", type: "domain", embedding: [0, 0.9, 0.43] });
    await vecStore.upsert({ uid: "d1", type: "domain", embedding: [0, 0, 1] });
    await vecStore.upsert({ uid: "d2", type: "domain", embedding: [0, 0.1, 0.99] });

    const allPairs = await vecStore.findAllPairs(0.75);
    expect(allPairs.ok).toBe(true);
    if (!allPairs.ok) return;
    expect((await dupStore.replaceAllPairs(allPairs.value)).ok).toBe(true);

    // 1) 正文「## 子领域」中的 mind -> mind-meta 已被自动过滤
    // 2) 非结构章节「## 边界」的引用（red -> uni）不会误过滤
    // 3) 已忽略的 d1--d2 在全量重算后仍保持 dismissed
    const pending = dupStore.getPendingPairs();
    expect(pending.map((p) => p.id)).toEqual([canonicalPairId("red", "uni").id]);
    expect(dupStore.getPair(canonicalPairId("d1", "d2").id)?.status).toBe("dismissed");

    // 验证严格按相似度降序返回
    await dupStore.replaceAllPairs([
      { nodeIdA: "red", nodeIdB: "uni", type: "domain", similarity: 0.78 },
      { nodeIdA: "red", nodeIdB: "d1", type: "domain", similarity: 0.95 },
      { nodeIdA: "uni", nodeIdB: "d2", type: "domain", similarity: 0.86 },
    ]);
    expect(dupStore.getPendingPairs().map((p) => p.similarity)).toEqual([0.95, 0.86, 0.78]);

    threshold = 0.85;
    expect(dupStore.getPendingPairs().map((p) => p.similarity)).toEqual([0.95, 0.86]);

    vecStore.dispose();
    notes.dispose();
  });

  it("batch-dismisses multiple pairs in a single commit and classifies relationship categories", async () => {
    const dupStore = new DuplicateStore(tmpDir, { getThreshold: () => 0.78 });
    await dupStore.replaceAllPairs([
      { nodeIdA: "a", nodeIdB: "b", type: "domain", similarity: 0.95 },
      { nodeIdA: "c", nodeIdB: "d", type: "theory", similarity: 0.91 },
      { nodeIdA: "e", nodeIdB: "f", type: "domain", similarity: 0.84 },
    ]);
    const ab = canonicalPairId("a", "b").id;
    const cd = canonicalPairId("c", "d").id;
    const ef = canonicalPairId("e", "f").id;

    expect(await dupStore.dismissPairs([ab, cd, "missing"])).toEqual({ ok: true, value: 2 });
    expect(await dupStore.dismissPairs([ab])).toEqual({ ok: true, value: 0 });
    expect(dupStore.getPendingPairs().map((p) => p.id)).toEqual([ef]);

    expect(classifyDuplicatePair({
      nameA: "形式语言与自动机理论 (Formal Languages and Automata Theory)",
      nameB: "自动机与形式语言理论 (Automata and Formal Language Theory)",
      parentsA: ["[[理论计算机科学]]"],
      parentsB: ["[[理论计算机科学]]"],
      similarity: 0.9551,
    })).toMatchObject({ category: "likely-duplicate", lexicalDuplicate: true });

    expect(classifyDuplicatePair({
      nameA: "巴丁表面态模型 (Bardeen Surface-State Model)",
      nameB: "巴丁表面态理论 (Bardeen Surface-State Theory)",
      parentsA: ["[[接触电阻]]"],
      parentsB: ["[[费米能级钉扎]]"],
      similarity: 0.9549,
    })).toMatchObject({ category: "likely-duplicate", lexicalDuplicate: true });

    expect(classifyDuplicatePair({
      nameA: "基础数学 (Pure Mathematics)",
      nameB: "纯粹数学 (Pure Mathematics)",
      parentsA: ["[[数学]]"],
      parentsB: ["[[数学]]"],
      similarity: 0.8934,
    })).toMatchObject({ category: "likely-duplicate", lexicalDuplicate: true });

    expect(classifyDuplicatePair({
      nameA: "Cahn 共格调幅分解理论",
      nameB: "共格调幅分解理论 (Theory of Coherent Spinodal Decomposition)",
      parentsA: ["[[调幅分解]]"],
      parentsB: ["[[卡恩–希利亚德理论]]"],
      similarity: 0.9455,
    })).toMatchObject({ category: "likely-duplicate", lexicalDuplicate: true });

    expect(classifyDuplicatePair({
      nameA: "弗勒利希高能判据 (Fröhlich High-Energy Criterion)",
      nameB: "冯·希佩尔低能判据 (von Hippel Low-Energy Criterion)",
      parentsA: ["[[介质击穿]]"],
      parentsB: ["[[介质击穿]]"],
      similarity: 0.9216,
    })).toMatchObject({ category: "same-parent", lexicalDuplicate: false });

    expect(classifyDuplicatePair({
      nameA: "单弯结模型 (Single-Kink Model)",
      nameB: "双弯结模型 (Double-Kink Model)",
      parentsA: ["[[Matthews–Blakeslee 力平衡理论]]"],
      parentsB: ["[[Matthews–Blakeslee 力平衡理论]]"],
      similarity: 0.9035,
    })).toMatchObject({ category: "same-parent", lexicalDuplicate: false });

    expect(classifyDuplicatePair({
      nameA: "薄膜电子输运 (Electronic Transport in Thin Films)",
      nameB: "薄膜热输运 (Thermal Transport in Thin Films)",
      parentsA: ["[[薄膜物理学]]"],
      parentsB: ["[[薄膜物理学]]"],
      similarity: 0.8363,
    })).toMatchObject({ category: "same-parent", lexicalDuplicate: false });

    expect(classifyDuplicatePair({
      nameA: "软物质物理学 (Soft Matter Physics)",
      nameB: "软物质化学 (Soft Matter Chemistry)",
      parentsA: ["[[凝聚态物理学]]"],
      parentsB: ["[[材料化学]]"],
      similarity: 0.8441,
    })).toMatchObject({ category: "cross-branch", lexicalDuplicate: false });

    expect(classifyDuplicatePair({
      nameA: "介电材料 (Dielectric Materials)",
      nameB: "电介质物理学 (Dielectric Physics)",
      parentsA: ["[[电子材料]]"],
      parentsB: ["[[固体物理学]]"],
      similarity: 0.9018,
    })).toMatchObject({ category: "likely-duplicate", lexicalDuplicate: false });

    expect(classifyDuplicatePair({
      nameA: "任意概念A (Alpha)",
      nameB: "任意概念B (Beta)",
      parentsA: ["[[父A]]"],
      parentsB: ["[[父A]]"],
      similarity: 0.80,
      hasDraft: true,
    })).toMatchObject({ category: "likely-duplicate" });
  });

  it("identifies residual domain buckets and recommends canonical merge targets", () => {
    expect(isResidualDomainBucket({ chinese: "其他社会科学", english: "Other Social Sciences" })).toBe(true);
    expect(isResidualDomainBucket({ chinese: "杂项领域", english: "" })).toBe(true);
    expect(isResidualDomainBucket({ chinese: "未分类", english: "" })).toBe(true);
    expect(isResidualDomainBucket({ chinese: "交叉分支", english: "Miscellaneous Topics" })).toBe(true);
    expect(isResidualDomainBucket({ chinese: "社会学", english: "Sociology" })).toBe(false);

    expect(recommendCanonicalNode({
      type: "theory",
      nodeIdA: "a",
      nameA: "Cahn 共格调幅分解理论",
      nodeIdB: "b",
      nameB: "共格调幅分解理论 (Theory of Coherent Spinodal Decomposition)",
    })).toEqual({ canonicalNodeId: "b", reason: "双语名称完整" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "其他社会科学 (Other Social Sciences)",
      nodeIdB: "b",
      nameB: "社会学 (Sociology)",
    })).toEqual({ canonicalNodeId: "b", reason: "非兜底分类名" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "磁性材料化学 (Chemistry of Magnetic Materials)",
      nodeIdB: "b",
      nameB: "磁性材料 (Magnetic Materials)",
    })).toEqual({ canonicalNodeId: "b", reason: "更通行的基础学科名" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "能源材料 (Energy Materials)",
      nodeIdB: "b",
      nameB: "能源材料化学 (Energy Materials Chemistry)",
    })).toEqual({ canonicalNodeId: "a", reason: "更通行的基础学科名" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "经济学与商学 (Economics and Business)",
      nodeIdB: "b",
      nameB: "经济学 (Economics)",
    })).toEqual({ canonicalNodeId: "b", reason: "更通行的基础学科名" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "概率论与数理统计 (Probability Theory and Mathematical Statistics)",
      nodeIdB: "b",
      nameB: "概率论 (Probability Theory)",
    })).toEqual({ canonicalNodeId: "b", reason: "更通行的基础学科名" });

    expect(recommendCanonicalNode({
      type: "domain",
      nodeIdA: "a",
      nameA: "媒体与传播 (Media and Communications)",
      nodeIdB: "b",
      nameB: "传播学 (Communication Studies)",
    })).toEqual({ canonicalNodeId: "b", reason: "单一标准学科名" });

    expect(recommendCanonicalNode({
      type: "theory",
      nodeIdA: "a",
      nameA: "甲理论 (Alpha Theory)",
      nodeIdB: "b",
      nameB: "乙理论 (Beta Theory)",
      backlinkCountA: 1,
      backlinkCountB: 5,
    })).toEqual({ canonicalNodeId: "b", reason: "被引用更多" });
  });
});

describe("backupAndResetData", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDir();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("snapshots settings and runtime files excluding backups/, then clears active runtime targets", async () => {
    const dataDir = path.join(tmpDir, "data");
    await fs.mkdir(path.join(dataDir, "backups", "older"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "workflows"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "cards"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "merge-drafts"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "vectors"), { recursive: true });

    await fs.writeFile(path.join(dataDir, "backups", "older", "keep.txt"), "old-backup", "utf8");
    await fs.writeFile(path.join(dataDir, "vectors.bin"), Buffer.from([1, 2, 3, 4]));
    await fs.writeFile(path.join(dataDir, "vectors-meta.json"), '{"version":"2.0.0"}', "utf8");
    await fs.writeFile(path.join(dataDir, "duplicate-pairs.json"), '{"version":"1.0.0","pairs":[]}', "utf8");
    await fs.writeFile(path.join(dataDir, "queue-state.json"), '{"version":"1.0.0"}', "utf8");
    await fs.writeFile(path.join(dataDir, "duplicate-merge-operations.json"), '{"version":"1.0.0"}', "utf8");
    await fs.writeFile(path.join(dataDir, "workflows", "wf1.json"), "{}", "utf8");
    await fs.writeFile(path.join(dataDir, "cards", "c1.json"), "{}", "utf8");
    await fs.writeFile(path.join(dataDir, "merge-drafts", "m1.json"), "{}", "utf8");
    await fs.writeFile(path.join(dataDir, "vectors", "index.json"), "{}", "utf8");

    const settings = createDefaultSettings();
    const res = await backupAndResetData(null as unknown as Vault, tmpDir, settings);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 不应递归备份 backups/ 目录。
    expect(res.value.backedUpFiles.some((f) => f.startsWith("backups/"))).toBe(false);
    expect(res.value.backedUpFiles).toContain("vectors.bin");
    expect(res.value.backedUpFiles).toContain("workflows/wf1.json");

    // 校验快照内容与既有旧备份仍完好。
    expect(await fs.readFile(path.join(res.value.backupDir, "runtime", "vectors.bin"))).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(await fs.readFile(path.join(res.value.backupDir, "settings.json"), "utf8")).toContain('"similarityThreshold": 0.72');
    expect(await fs.readFile(path.join(dataDir, "backups", "older", "keep.txt"), "utf8")).toBe("old-backup");

    // 活动运行文件与目录均已清理。
    await expect(fs.access(path.join(dataDir, "vectors.bin"))).rejects.toThrow();
    await expect(fs.access(path.join(dataDir, "workflows"))).rejects.toThrow();
    await expect(fs.access(path.join(dataDir, "cards"))).rejects.toThrow();
    await expect(fs.access(path.join(dataDir, "merge-drafts"))).rejects.toThrow();
    await expect(fs.access(path.join(dataDir, "vectors"))).rejects.toThrow();
  });

  it("strips LaTeX math markup from concept names and filenames", () => {
    expect(stripConceptNameMarkup("$P_b$ 型中心 ($P_b$-type Centers)")).toBe("P_b 型中心 (P_b-type Centers)");
    expect(stripConceptNameMarkup("$\\mathrm{CH^+}$ 丰度问题 (CH+ Problem)")).toBe("CH+ 丰度问题 (CH+ Problem)");
    expect(stripConceptNameMarkup("接触半角 $\\theta$")).toBe("接触半角 θ");
    expect(stripConceptNameMarkup("有效电势降 $V_{\\mathrm{EFF}}$")).toBe("有效电势降 V_EFF");
    expect(sanitizeFileName("$P_b$ 型中心 ($P_b$-type Centers)")).toBe("P_b 型中心 (P_b-type Centers)");
    expect(sanitizeFileName("**规范群** $N$")).toBe("规范群 N");
  });
});
