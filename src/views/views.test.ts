import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type Plugin, TFile, WorkspaceLeaf } from "obsidian";
import { augment, noticeMessages } from "../../__mocks__/obsidian";
import {
  createDefaultSettings,
  type DefinePreview,
  type DuplicateMergeImpact,
  type DuplicateMergeOperation,
  type DuplicateMergePreview,
  type PatchPreviewItem,
  type PluginSettings,
  type QueueSnapshot,
  type TaskRecord,
  type VerifyIssue,
} from "../shared/types";
import { err, ok } from "../shared/utils";
import {
  CRSettingsTab,
  MergeModal,
  PatchReviewModal,
  QuickCreateModal,
  StatusBarController,
  VIEW_TYPE_CR_WORKBENCH,
  WorkbenchView,
  type ActiveNoteInfo,
  type DuplicatePairView,
  type MergeDraftStatus,
  type SettingsPort,
  type WorkbenchPort,
} from "./index";

function makeFile(path: string, basename?: string): TFile {
  const f = new TFile();
  f.path = path;
  f.basename = basename ?? path.split("/").pop()?.replace(/\.md$/, "") ?? path;
  f.name = `${f.basename}.md`;
  return f;
}

function makeDefinePreview(): DefinePreview {
  return {
    coreDefinition: "描述系统演化的数学理论。",
    candidates: {
      domain: { name: { chinese: "动力系统领域", english: "Dynamical Systems" }, confidence: 0.4 },
      issue: { name: { chinese: "动力系统议题", english: "Dynamical Systems" }, confidence: 0.1 },
      theory: { name: { chinese: "动力系统理论", english: "Dynamical Systems" }, confidence: 0.92 },
      entity: { name: { chinese: "动力系统实体", english: "Dynamical Systems" }, confidence: 0.2 },
      mechanism: { name: { chinese: "动力系统机制", english: "Dynamical Systems" }, confidence: 0.3 },
    },
  };
}

function makePairView(): DuplicatePairView {
  return {
    pair: {
      id: "pair-1",
      nodeIdA: "uid-a",
      nodeIdB: "uid-b",
      type: "theory",
      similarity: 0.91,
      status: "pending",
    },
    nameA: "熵增原理",
    nameB: "热力学第二定律",
    pathA: "C-知识库/3-理论/熵增原理.md",
    pathB: "C-知识库/3-理论/热力学第二定律.md",
  };
}

function makeMergePreview(overrides?: {
  body?: string;
  redundantContent?: string;
  conflicts?: string[];
  linkReplacements?: number;
}): DuplicateMergePreview {
  return {
    pairId: "pair-1",
    type: "theory",
    similarity: 0.91,
    canonical: {
      nodeId: "uid-a",
      path: "C-知识库/3-理论/熵增原理.md",
      content: "---\nname: 熵增原理\n---\n\n两篇共有的完整内容",
      contentHash: "hash-a",
      frontmatter: {
        cruid: "uid-a",
        type: "theory",
        name: "熵增原理",
        status: "draft",
        created: "2026-01-01 00:00:00",
        updated: "2026-01-01 00:00:00",
        aliases: [],
        tags: ["物理"],
        parents: [],
      },
    },
    redundant: {
      nodeId: "uid-b",
      path: "C-知识库/3-理论/热力学第二定律.md",
      content: overrides?.redundantContent ?? "---\nname: 热力学第二定律\n---\n\n两篇共有的完整内容",
      contentHash: "hash-b",
      frontmatter: {
        cruid: "uid-b",
        type: "theory",
        name: "热力学第二定律",
        status: "draft",
        created: "2026-01-01 00:00:00",
        updated: "2026-01-01 00:00:00",
        aliases: [],
        tags: ["热力学"],
        parents: [],
      },
    },
    linkRepairPlan: {
      entries:
        (overrides?.linkReplacements ?? 2) > 0
          ? [{ path: "C-知识库/1-领域/物理学.md", expectedContent: "", replacementContent: "", replacements: overrides?.linkReplacements ?? 2 }]
          : [],
      replacementCount: overrides?.linkReplacements ?? 2,
      skipped: [],
    },
    draft: {
      pairId: "pair-1",
      canonicalNodeId: "uid-a",
      redundantNodeId: "uid-b",
      canonicalContentHash: "hash-a",
      redundantContentHash: "hash-b",
      body: overrides?.body ?? "两篇共有的完整内容",
      name: "熵增原理",
      aliases: ["第二定律"],
      tags: ["物理", "热力学"],
      parents: ["[[物理学]]"],
      sourceUids: ["uid-a", "uid-b"],
      conflicts: overrides?.conflicts ?? [],
    },
  };
}

function createMockWorkbenchPort() {
  let queue: QueueSnapshot = { paused: false, tasks: [] };
  const queueListeners = new Set<(s: QueueSnapshot) => void>();
  let duplicates: DuplicatePairView[] = [];
  const dupListeners = new Set<() => void>();
  let recoveries: DuplicateMergeOperation[] = [];
  let draftStatus: MergeDraftStatus = { state: "idle" };
  let activeFile: TFile | null = null;
  const activeFileListeners = new Set<(f: TFile | null) => void>();
  const notesListeners = new Set<() => void>();

  const port: WorkbenchPort = {
    defineConcept: vi.fn(async () => ok(makeDefinePreview())),
    confirmCreate: vi.fn(async (concept) => ok({ file: makeFile(`C-知识库/${concept.name.chinese}.md`), title: concept.name.chinese })),
    getActiveFile: () => activeFile,
    getNoteInfo: vi.fn(async (file): Promise<ActiveNoteInfo> => ({
      file,
      path: file.path,
      isKnowledgeNote: file.path.startsWith("C-知识库/"),
      cruid: "uid-1",
      title: file.basename,
      type: "theory",
      status: "draft",
      raw: "sample",
    })),
    subscribeActiveFile: (cb) => {
      activeFileListeners.add(cb);
      return () => activeFileListeners.delete(cb);
    },
    subscribeNotesChange: (cb) => {
      notesListeners.add(cb);
      return () => notesListeners.delete(cb);
    },
    openFile: vi.fn(async () => {}),
    openSettings: vi.fn(),
    getExpandCandidates: vi.fn(async () => ok([])),
    confirmExpand: vi.fn(async (c) => ok({ succeeded: c.length, updated: 0, failed: [] })),
    getVerifyIssues: vi.fn(async () => []),
    toggleVerifyIssue: vi.fn(async () => ok(undefined)),
    jumpToVerifyIssue: vi.fn(async () => {}),
    generateVerifyFix: vi.fn(async () => ok({ expectedRaw: "raw", items: [] })),
    generateRevise: vi.fn(async () => ok({ expectedRaw: "raw", items: [] })),
    applyPatches: vi.fn(async (_f, _raw, items) => ok({ appliedCount: items.length, skippedCount: 0 })),
    startVerify: vi.fn(async () => ok(undefined)),
    startCards: vi.fn(async () => ok(undefined)),
    getQueueSnapshot: () => queue,
    subscribeQueue: (cb) => {
      queueListeners.add(cb);
      return () => queueListeners.delete(cb);
    },
    pauseQueue: vi.fn(() => {
      queue = { ...queue, paused: true };
      queueListeners.forEach((cb) => cb(queue));
    }),
    resumeQueue: vi.fn(() => {
      queue = { ...queue, paused: false, pausedStages: [] };
      queueListeners.forEach((cb) => cb(queue));
    }),
    resumeStage: vi.fn((stageId) => {
      queue = { ...queue, pausedStages: (queue.pausedStages ?? []).filter((id) => id !== stageId) };
      queueListeners.forEach((cb) => cb(queue));
    }),
    cancelTask: vi.fn(async () => ok(undefined)),
    retryTask: vi.fn(async () => ok(undefined)),
    retryAllFailed: vi.fn(async () => ok(1)),
    removeTask: vi.fn(async () => ok(undefined)),
    clearTerminalTasks: vi.fn(async () => ok(1)),
    getPendingDuplicates: () => duplicates,
    subscribeDuplicates: (cb) => {
      dupListeners.add(cb);
      return () => dupListeners.delete(cb);
    },
    dismissDuplicate: vi.fn(async () => ok(undefined)),
    dismissDuplicates: vi.fn(async (ids) => ok(ids.length)),
    previewMergeImpact: vi.fn(async (_pairId, canonicalId): Promise<{ ok: true; value: DuplicateMergeImpact }> => {
      const keepA = !canonicalId || canonicalId === "uid-a";
      return ok({
        pairId: "pair-1",
        type: "theory",
        similarity: 0.91,
        canonical: keepA
          ? { nodeId: "uid-a", path: "C-知识库/3-理论/熵增原理.md", name: "熵增原理" }
          : { nodeId: "uid-b", path: "C-知识库/3-理论/热力学第二定律.md", name: "热力学第二定律" },
        redundant: keepA
          ? { nodeId: "uid-b", path: "C-知识库/3-理论/热力学第二定律.md", name: "热力学第二定律" }
          : { nodeId: "uid-a", path: "C-知识库/3-理论/熵增原理.md", name: "熵增原理" },
        linkedPaths: ["C-知识库/1-领域/物理学.md"],
        linkReplacements: 2,
        ambiguousLinks: [],
      });
    }),
    startMergeDraft: vi.fn(async () => ok({ taskId: "merge-task-1" })),
    getMergeDraft: vi.fn(() => draftStatus),
    analyzeMergeReview: vi.fn((source: string, draftBody: string) => {
      const lines = source
        .split(/\r?\n/)
        .filter((l: string) => l.trim().length > 0)
        .map((text: string) => ({ text, missing: !draftBody.includes(text.trim()) }));
      return {
        lines,
        missingLines: lines.filter((l: { missing: boolean }) => l.missing).length,
        missingFacts: [],
      };
    }),
    confirmMerge: vi.fn(async (_pairId, preview, _draft, onPhase) => {
      onPhase?.("canonical-written");
      onPhase?.("links-repaired");
      onPhase?.("redundant-trash-pending");
      onPhase?.("completed");
      return ok({
        id: "op-1",
        version: "1.0.0" as const,
        phase: "completed" as const,
        preview,
        canonicalTargetContent: "",
        completedPaths: [],
        updatedAt: Date.now(),
      });
    }),
    getRecoveryOperations: () => recoveries,
    resumeMerge: vi.fn(async (id) =>
      ok({
        id,
        version: "1.0.0" as const,
        phase: "completed" as const,
        preview: makeMergePreview(),
        canonicalTargetContent: "",
        completedPaths: [],
        updatedAt: Date.now(),
      }),
    ),
    discardRecovery: vi.fn(async () => ok(undefined)),
    getTaskAvailability: vi.fn(() => ({ available: true })),
  };

  return {
    port,
    setQueue: (next: QueueSnapshot) => {
      queue = next;
      queueListeners.forEach((cb) => cb(queue));
    },
    setDuplicates: (next: DuplicatePairView[]) => {
      duplicates = next;
      dupListeners.forEach((cb) => cb());
    },
    setRecoveries: (next: DuplicateMergeOperation[]) => {
      recoveries = next;
      dupListeners.forEach((cb) => cb());
    },
    setDraftStatus: (next: MergeDraftStatus) => {
      draftStatus = next;
    },
    emitActiveFile: (file: TFile | null) => {
      activeFile = file;
      activeFileListeners.forEach((cb) => cb(file));
    },
  };
}

function createMockSettingsPort() {
  let settings: PluginSettings = createDefaultSettings();
  const listeners = new Set<(s: PluginSettings) => void>();
  const port: SettingsPort = {
    getSettings: () => settings,
    updateSettings: vi.fn(async (patch) => {
      settings = { ...settings, ...patch };
      listeners.forEach((cb) => cb(settings));
      return ok(settings);
    }),
    replaceSettings: vi.fn(async (next) => {
      settings = next;
      listeners.forEach((cb) => cb(settings));
      return ok(settings);
    }),
    subscribeSettings: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    probeProvider: vi.fn(async () => ({ chat: true, embedding: true, embeddingProbe: { model: "embed", actualDimensions: 1536 } })),
    exportPublicSettings: vi.fn(() => ({ defaultProviderId: settings.defaultProviderId, providers: { openai: { apiKey: "[REDACTED]" } } })),
    backupAndReset: vi.fn(async () => ok({ backupPath: "data/backups/2026-12-24" })),
    scanVectorMaintenance: vi.fn(async () => ok({ indexedEntries: 12, missingNotes: [], staleEntries: 1, legacyFilesPendingMigration: 2 })),
    rebuildVectors: vi.fn(async () => ok({ indexed: 12, skipped: 0, failed: 0 })),
    backfillVectors: vi.fn(async () => ok({ indexed: 3, skipped: 9, failed: 0 })),
    cleanupLegacyVectors: vi.fn(async () => ok({ indexed: 0, skipped: 0, failed: 0, removed: 2 })),
    reindexSingleNote: vi.fn(async () => ok({ indexed: 1, skipped: 0, failed: 0 })),
  };
  return { port, getSettings: () => settings, setSettings: (s: PluginSettings) => { settings = s; } };
}

beforeEach(() => {
  noticeMessages.length = 0;
  document.body.replaceChildren();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("StatusBarController", () => {
  it("shows compact live counts and opens workbench on click", () => {
    const mock = createMockWorkbenchPort();
    const el = augment(document.createElement("div"));
    const onOpen = vi.fn();
    const ctrl = new StatusBarController(el, mock.port, onOpen);

    expect(el.textContent).toBe("CR");

    mock.setQueue({
      paused: false,
      tasks: [
        {
          id: "t1",
          workflowId: "w1",
          nodeId: "n1",
          stageId: "core",
          queueOrder: 1,
          state: "running",
          createdAt: 1,
          updatedAt: 1,
          attempt: 1,
        },
        {
          id: "t2",
          workflowId: "w1",
          nodeId: "n2",
          stageId: "tag",
          queueOrder: 2,
          state: "failed",
          createdAt: 1,
          updatedAt: 1,
          attempt: 1,
        },
      ],
    });
    mock.setDuplicates([makePairView()]);

    expect(el.textContent).toContain("1 运行中");
    expect(el.textContent).toContain("1 失败");
    expect(el.textContent).toContain("1 相似");

    el.click();
    expect(onOpen).toHaveBeenCalledTimes(1);

    ctrl.dispose();
    mock.setDuplicates([]);
    // 已释放监听，文本不再更新
    expect(el.textContent).toContain("1 相似");
  });

  it("shows partial pause status and stage labels when only specific stages are paused", () => {
    const mock = createMockWorkbenchPort();
    const el = augment(document.createElement("div"));
    const ctrl = new StatusBarController(el, mock.port, vi.fn());

    mock.setQueue({
      paused: false,
      pausedStages: ["core", "tag"],
      tasks: [
        {
          id: "t1",
          workflowId: "w1",
          nodeId: "n1",
          stageId: "verify",
          queueOrder: 1,
          state: "running",
          createdAt: 1,
          updatedAt: 1,
          attempt: 1,
        },
      ],
    });

    expect(el.textContent).toContain("部分暂停");
    expect(el.classList.contains("is-paused")).toBe(true);
    expect(el.getAttribute("title")).toContain("撰写核心");
    expect(el.getAttribute("title")).toContain("生成标签");
    ctrl.dispose();
  });
});

describe("QuickCreateModal", () => {
  it("runs define, displays sorted candidates, and confirms create", async () => {
    const mock = createMockWorkbenchPort();
    const modal = new QuickCreateModal(new App(), mock.port);
    modal.open();

    modal.inputEl.value = "动力系统";
    await modal.runDefine("动力系统");

    const options = modal.getSuggestions("动力系统");
    expect(options[0].kind).toBe("candidate");
    expect(options[0].type).toBe("theory");
    expect(options[0].confidence).toBe(0.92);

    modal.onChooseSuggestion(options[0], new MouseEvent("click"));
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.port.confirmCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "theory",
        source: "define",
      }),
    );
  });
});

describe("PatchReviewModal", () => {
  it("renders selectable and skipped patches and applies on Ctrl+Enter", async () => {
    const mock = createMockWorkbenchPort();
    const file = makeFile("C-知识库/3-理论/测试.md");
    const items: PatchPreviewItem[] = [
      {
        patch: { issueIndex: 0, original: "旧句子", replacement: "新句子", reason: "修正术语" },
        applicable: true,
        selected: true,
      },
      {
        patch: { issueIndex: 1, original: "找不到的话", replacement: "替换", reason: "补充说明" },
        applicable: false,
        skipReason: "原文未找到",
        selected: false,
      },
    ];

    const onApplied = vi.fn();
    const modal = new PatchReviewModal(new App(), mock.port, {
      title: "审阅修改建议",
      file,
      expectedRaw: "旧句子",
      items,
      markVerifyIndices: [0],
      onApplied,
    });
    modal.open();

    expect(modal.contentEl.textContent).toContain("可应用 1 条");
    expect(modal.contentEl.textContent).toContain("已跳过 1 条");
    expect(modal.contentEl.textContent).toContain("原文未找到");

    const checkboxes = modal.contentEl.querySelectorAll<HTMLInputElement>("input[data-patch-checkbox]");
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].disabled).toBe(true);

    modal.contentEl.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.port.applyPatches).toHaveBeenCalledTimes(1);
    expect(onApplied).toHaveBeenCalledWith(1);
  });

  it("only checks issues whose suggestions are all applicable and selected", async () => {
    const { port } = createMockWorkbenchPort();
    const file = makeFile("C-知识库/核查.md");
    const items = [1, 1, 2, 3, 3].map((issueIndex, index) => ({
      patch: { issueIndex, original: `片段${index}`, replacement: "修正", reason: "术语" },
      applicable: index !== 4,
      selected: true,
    }));
    const modal = new PatchReviewModal(new App(), port, {
      title: "审阅核查修复建议",
      file,
      expectedRaw: "正文",
      items,
      markVerifyIndices: [1, 2, 3, 4],
    });
    modal.open();
    modal.contentEl.querySelector<HTMLInputElement>('[data-patch-checkbox="1"]')!.click();
    modal.contentEl.querySelector<HTMLButtonElement>(".mod-cta")!.click();
    expect(port.applyPatches).toHaveBeenCalledWith(file, "正文", [items[0], items[2], items[3]], [2]);
  });

  it("keeps modal open and shows error on content conflict", async () => {
    const mock = createMockWorkbenchPort();
    vi.mocked(mock.port.applyPatches).mockResolvedValueOnce(
      err("E321_MERGE_CONTENT_CHANGED", "笔记已发生变化，请重新生成。"),
    );
    const modal = new PatchReviewModal(new App(), mock.port, {
      title: "审阅修改建议",
      file: makeFile("C-知识库/3-理论/测试.md"),
      expectedRaw: "raw",
      items: [
        { patch: { original: "a", replacement: "b", reason: "r" }, applicable: true, selected: true },
      ],
    });
    modal.open();
    const btn = Array.from(modal.contentEl.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("应用选中修改"),
    );
    btn?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.body.contains(modal.containerEl)).toBe(true);
    expect(modal.contentEl.textContent).toContain("笔记已发生变化");
  });
});

describe("MergeModal", () => {
  it("loads impact preview before allowing generation and reloads when canonical changes", async () => {
    const mock = createMockWorkbenchPort();
    const modal = new MergeModal(new App(), mock.port, { pair: makePairView() });
    modal.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.port.previewMergeImpact).toHaveBeenCalledWith("pair-1", "uid-a");
    expect(modal.contentEl.textContent).toContain("保留并改写");
    expect(modal.contentEl.textContent).toContain("2 处链接");

    const radios = modal.contentEl.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    radios[1].checked = true;
    radios[1].dispatchEvent(new Event("change"));
    await Promise.resolve();
    expect(mock.port.previewMergeImpact).toHaveBeenCalledWith("pair-1", "uid-b");
  });

  it("closes with a notice once generation is queued, and stays open when queuing fails", async () => {
    const mock = createMockWorkbenchPort();
    vi.mocked(mock.port.startMergeDraft).mockResolvedValueOnce(err("E102_CONFIG_ERROR", "合并任务模型不可用"));
    const modal = new MergeModal(new App(), mock.port, { pair: makePairView() });
    modal.open();
    await Promise.resolve();
    await Promise.resolve();
    const clickStart = async () => {
      Array.from(modal.contentEl.querySelectorAll("button"))
        .find((b) => b.textContent === "生成合并稿")
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    };

    await clickStart();
    expect(document.body.contains(modal.containerEl)).toBe(true);
    expect(modal.contentEl.textContent).toContain("合并任务模型不可用");

    await clickStart();
    expect(document.body.contains(modal.containerEl)).toBe(false);
    expect(noticeMessages.map((item) => item.message).join()).toContain("已开始生成合并稿");
  });

  it("explains the previous failure when reopened", async () => {
    const mock = createMockWorkbenchPort();
    mock.setDraftStatus({ state: "failed", taskId: "merge-task-1", errorMessage: "触发速率限制 (429)" });
    const modal = new MergeModal(new App(), mock.port, { pair: makePairView() });
    modal.open();
    await Promise.resolve();
    await Promise.resolve();
    expect(modal.contentEl.textContent).toContain("上次生成失败：触发速率限制 (429)");
    modal.close();
  });

  it("shows plain summary up front with collapsed draft editor and source coverage", async () => {
    const mock = createMockWorkbenchPort();
    const keptPreview = makeMergePreview();
    const modal = new MergeModal(new App(), mock.port, {
      pair: makePairView(),
      initialPreview: keptPreview,
    });
    modal.open();
    await Promise.resolve();

    expect(modal.contentEl.textContent).toContain("两篇原文的各行内容都能在合并稿中找到");
    expect(modal.contentEl.textContent).toContain("将 1 篇笔记中的 2 处链接改为指向它");
    const details = modal.contentEl.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector("textarea")).not.toBeNull();
    modal.close();

    const missingPreview = makeMergePreview({
      body: "无关正文",
      redundantContent: "---\nname: 热力学第二定律\n---\n\n只在旧笔记里出现的一段说明",
      conflicts: ["两篇给出的年份不同"],
      linkReplacements: 0,
    });
    const modal2 = new MergeModal(new App(), mock.port, {
      pair: makePairView(),
      initialPreview: missingPreview,
    });
    modal2.open();
    await Promise.resolve();

    expect(modal2.contentEl.textContent).toContain("原文有 2 行内容");
    expect(modal2.contentEl.textContent).toContain("两篇给出的年份不同");
    expect(modal2.contentEl.textContent).toContain("仅供了解，不需要你判断，也不影响合并。");
    modal2.close();
  });

  it("reports confirm phases and closes on success", async () => {
    const mock = createMockWorkbenchPort();
    const onMerged = vi.fn();
    const modal = new MergeModal(new App(), mock.port, {
      pair: makePairView(),
      initialPreview: makeMergePreview(),
      onMerged,
    });
    modal.open();
    await Promise.resolve();

    const confirmBtn = Array.from(modal.contentEl.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("写入并移入回收站"),
    );
    confirmBtn?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.port.confirmMerge).toHaveBeenCalledTimes(1);
    expect(onMerged).toHaveBeenCalledTimes(1);
    expect(document.body.contains(modal.containerEl)).toBe(false);
  });

  it("defaults canonical choice to recommendedCanonicalNodeId and displays recommendation badge", async () => {
    const mock = createMockWorkbenchPort();
    const pair: DuplicatePairView = {
      ...makePairView(),
      recommendedCanonicalNodeId: "uid-b",
      recommendedCanonicalReason: "更通行的基础学科名",
    };
    const modal = new MergeModal(new App(), mock.port, { pair });
    modal.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.port.previewMergeImpact).toHaveBeenCalledWith("pair-1", "uid-b");
    const radios = modal.contentEl.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios[0].checked).toBe(false);
    expect(radios[1].checked).toBe(true);
    const badge = modal.contentEl.querySelector(".cr-merge-choice__name .cr-badge--ready");
    expect(badge?.textContent).toBe("推荐保留");
    expect(badge?.getAttribute("title")).toBe("更通行的基础学科名");
    modal.close();
  });
});

describe("WorkbenchView", () => {
  it("offers the merge entry only when there is something to start or review", async () => {
    const mock = createMockWorkbenchPort();
    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();
    const labels = () =>
      Array.from(view.contentEl.querySelectorAll(".cr-dup-card__actions button")).map((b) => b.textContent);

    mock.setDuplicates([makePairView()]);
    expect(labels()).toEqual(["合并", "忽略"]);
    mock.setDuplicates([{ ...makePairView(), draftStatus: "generating" }]);
    expect(labels()).toEqual(["忽略"]);
    mock.setDuplicates([{ ...makePairView(), draftStatus: "ready" }]);
    expect(labels()).toEqual(["查看合并稿", "忽略"]);
    await view.onClose();
  });

  it("lets existing notes be updated from the expand panel and reports items that were not handled", async () => {
    const mock = createMockWorkbenchPort();
    const base = { type: "issue" as const, coreDefinition: "", source: "hierarchical-expand" as const, parents: ["[[形而上学]]"], exists: true };
    vi.mocked(mock.port.getExpandCandidates).mockResolvedValueOnce(ok([
      { ...base, name: { chinese: "持存问题", english: "" } },
      {
        ...base,
        name: { chinese: "共相问题", english: "" },
        update: { path: "共相问题.md", name: "共相问题", sourcePath: "形而上学.md", parents: ["[[形而上学]]"] },
      },
    ]));
    vi.mocked(mock.port.confirmExpand).mockResolvedValueOnce(
      ok({ succeeded: 0, updated: 1, failed: [{ name: "个体化问题", message: "已有同名笔记" }] }),
    );
    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();
    await view.setActiveFile(makeFile("C-知识库/1-领域/形而上学.md"));
    const button = (text: string) =>
      Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === text)!;
    button("拓展笔记").click();
    await Promise.resolve();
    await Promise.resolve();

    const boxes = () => Array.from(view.contentEl.querySelectorAll<HTMLInputElement>(".cr-expand-row input"));
    expect(boxes().map((box) => box.disabled)).toEqual([true, false]);
    expect(view.contentEl.textContent).toContain("上级改为：形而上学");
    boxes()[1].checked = true;
    boxes()[1].dispatchEvent(new Event("change"));
    button("更新选中（1）").click();
    await Promise.resolve();
    await Promise.resolve();
    expect(view.contentEl.textContent).toContain("已更新 1 篇已有笔记。");
    expect(view.contentEl.textContent).toContain("「个体化问题」未处理：已有同名笔记");
    await view.onClose();
  });

  it("supports define timer + cancel abort clearing input", async () => {
    vi.useFakeTimers();
    const mock = createMockWorkbenchPort();
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(mock.port.defineConcept).mockImplementationOnce(
      (_input, signal) =>
        new Promise((resolve) => {
          capturedSignal = signal;
          signal?.addEventListener("abort", () => {
            resolve(err("E207_PROVIDER_ABORTED", "aborted"));
          });
        }),
    );

    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    expect(view.getViewType()).toBe(VIEW_TYPE_CR_WORKBENCH);
    await view.onOpen();

    const input = view.contentEl.querySelector<HTMLInputElement>('input[aria-label="输入概念"]')!;
    input.value = "热力学";
    input.dispatchEvent(new Event("input"));

    const startBtn = Array.from(view.contentEl.querySelectorAll("button")).find(
      (b) => b.textContent === "识别概念",
    )!;
    startBtn.click();
    vi.advanceTimersByTime(2000);

    expect(view.contentEl.textContent).toContain("已用 2s");
    const cancelBtn = Array.from(view.contentEl.querySelectorAll("button")).find(
      (b) => b.textContent === "取消",
    )!;
    cancelBtn.click();

    expect(capturedSignal?.aborted).toBe(true);
    const clearedInput = view.contentEl.querySelector<HTMLInputElement>('input[aria-label="输入概念"]')!;
    expect(clearedInput.value).toBe("");
    await view.onClose();
  });

  it("persists revise draft per note across panel collapse and note switching", async () => {
    const mock = createMockWorkbenchPort();
    const fileA = makeFile("C-知识库/3-理论/笔记A.md");
    const fileB = makeFile("C-知识库/3-理论/笔记B.md");
    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();

    await view.setActiveFile(fileA);
    const openRevise = () =>
      Array.from(view.contentEl.querySelectorAll("button")).find(
        (b) => b.textContent === "局部修订",
      )!;

    openRevise().click();
    const areaA = view.contentEl.querySelector<HTMLTextAreaElement>("textarea.cr-revise-input")!;
    areaA.value = "补充边界条件示例";
    areaA.dispatchEvent(new Event("input"));

    // 切到笔记 B
    await view.setActiveFile(fileB);
    openRevise().click();
    const areaB = view.contentEl.querySelector<HTMLTextAreaElement>("textarea.cr-revise-input")!;
    expect(areaB.value).toBe("");

    // 切回笔记 A，草稿仍在
    await view.setActiveFile(fileA);
    openRevise().click();
    const areaARestored = view.contentEl.querySelector<HTMLTextAreaElement>(
      "textarea.cr-revise-input",
    )!;
    expect(areaARestored.value).toBe("补充边界条件示例");

    // 按 Esc 收起面板
    view.contentEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(view.contentEl.querySelector(".cr-revise-panel")).toBeNull();
    await view.onClose();
  });

  it.each([
    { action: "startVerify", label: "事实核查" },
    { action: "startCards", label: "生成记忆卡片" },
  ] as const)("keeps late $action feedback on the originating file", async ({ action, label }) => {
    const { port } = createMockWorkbenchPort();
    let finish!: (result: ReturnType<typeof err>) => void;
    vi.mocked(port[action]).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = new WorkbenchView(new WorkspaceLeaf(), port);
    await view.onOpen();
    await view.setActiveFile(makeFile("C-知识库/甲.md"));
    Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === label)!.click();
    await view.setActiveFile(makeFile("C-知识库/乙.md"));
    finish(err("E303_STORAGE_ERROR", "入队失败"));
    await vi.waitFor(() => expect(noticeMessages.map((n) => n.message)).toContain("「甲」入队失败"));
    expect(view.contentEl.textContent).not.toContain("入队失败");
    await view.onClose();
  });

  it("discards an earlier expansion result if another note's candidates are open", async () => {
    const { port } = createMockWorkbenchPort();
    let finish!: (result: ReturnType<typeof err>) => void;
    vi.mocked(port.getExpandCandidates).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = new WorkbenchView(new WorkspaceLeaf(), port);
    const expand = () => Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === "拓展笔记")!.click();
    await view.onOpen();
    await view.setActiveFile(makeFile("C-知识库/甲.md"));
    expand();
    await view.setActiveFile(makeFile("C-知识库/乙.md"));
    expand();
    await vi.waitFor(() => expect(view.contentEl.textContent).toContain("未发现可拓展的新概念"));
    finish(err("E303_STORAGE_ERROR", "甲加载失败"));
    await Promise.resolve();
    expect(view.contentEl.textContent).toContain("未发现可拓展的新概念");
    await view.onClose();
  });

  it("ignores stale issue data when a previous note finishes loading after the current note", async () => {
    const { port } = createMockWorkbenchPort();
    const view = new WorkbenchView(new WorkspaceLeaf(), port);
    await view.onOpen();
    const issue = { index: 1, line: 7, checked: false, rawBlock: "内容" };
    let finish!: (issues: VerifyIssue[]) => void;
    vi.mocked(port.getVerifyIssues)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([{ ...issue, title: "乙问题" }]);
    const firstLoad = view.setActiveFile(makeFile("C-知识库/甲.md"));
    await vi.waitFor(() => expect(port.getVerifyIssues).toHaveBeenCalledOnce());
    await view.setActiveFile(makeFile("C-知识库/乙.md"));
    finish([{ ...issue, title: "甲问题" }]);
    await firstLoad;
    Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === "局部修订")!.click();
    expect(view.contentEl.querySelector(".cr-verify-issue__title")?.textContent).toBe("乙问题");
    await view.onClose();
  });

  describe.each([
    { action: "generateRevise", panel: ".cr-revise-panel", title: "审阅局部修订建议" },
    { action: "generateVerifyFix", panel: ".cr-verify-issues", title: "审阅核查修复建议" },
  ] as const)("$action", ({ action, panel, title }) => {
    const fileA = makeFile("C-知识库/3-理论/笔记A.md");
    const fileB = makeFile("C-知识库/3-理论/笔记B.md");

    async function startRequest() {
      const { port } = createMockWorkbenchPort();
      vi.mocked(port.getVerifyIssues).mockResolvedValue([
        { index: 1, line: 10, title: "术语", checked: false, rawBlock: "术语" },
      ]);
      let finish!: (result: Awaited<ReturnType<typeof port.generateRevise>>) => void;
      vi.mocked(port[action]).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const view = new WorkbenchView(new WorkspaceLeaf(), port);
      await view.onOpen();
      const openPanel = () => {
        if (action === "generateRevise") {
          Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === "局部修订")!.click();
          const area = view.contentEl.querySelector<HTMLTextAreaElement>("textarea.cr-revise-input")!;
          if (!area.disabled) {
            area.value = "修正术语";
            area.dispatchEvent(new Event("input"));
          }
        }
      };
      const submit = () => view.contentEl.querySelector<HTMLButtonElement>(`${panel} button.mod-cta`)!;
      await view.setActiveFile(fileA);
      openPanel();
      submit().click();
      expect(submit().disabled).toBe(true);
      return { port, view, finish, submit, openPanel };
    }

    it("keeps the other file usable and routes its own failure inline", async () => {
      const { port, view, finish, submit, openPanel } = await startRequest();
      await view.setActiveFile(fileB);
      openPanel();
      expect(submit().disabled).toBe(false);
      expect(submit().textContent).toBe("生成修改建议");
      vi.mocked(port[action]).mockResolvedValueOnce(err("E204_PROVIDER_ERROR", "乙失败"));
      submit().click();
      await vi.waitFor(() => expect(view.contentEl.textContent).toContain("乙失败"));
      expect(submit().disabled).toBe(false);
      finish(err("E204_PROVIDER_ERROR", "甲失败"));
      await vi.waitFor(() => expect(noticeMessages.map((n) => n.message)).toContain("「笔记A」生成修改建议失败：甲失败"));
      expect(view.contentEl.textContent).toContain("乙失败");
      expect(view.contentEl.textContent).not.toContain("甲失败");
      await view.setActiveFile(fileA);
      openPanel();
      expect(submit().disabled).toBe(false);
      await view.onClose();
    });

    it("applies late results to the named file and leaves the current panel intact", async () => {
      const { port, view, finish, submit, openPanel } = await startRequest();
      await view.setActiveFile(fileB);
      openPanel();
      const button = submit();
      const item = {
        patch: { issueIndex: 1, original: "原文", replacement: "改文", reason: "修订" },
        selected: true, applicable: true,
      };
      finish(ok({ expectedRaw: "原文", items: [item] }));
      await vi.waitFor(() => expect(document.body.textContent).toContain(`${title} · 笔记A`));
      document.body.querySelector<HTMLButtonElement>(".cr-patch-modal .mod-cta")!.click();
      await vi.waitFor(() => expect(document.querySelector(".cr-patch-modal")).toBeNull());
      expect(port.applyPatches).toHaveBeenCalledWith(fileA, "原文", [item], action === "generateVerifyFix" ? [1] : undefined);
      expect(submit()).toBe(button);
      expect(view.contentEl.querySelector(".cr-note-head__title")?.textContent).toBe("笔记B");
      await view.onClose();
    });

    it("restores pending state on return and unlocks after an inline failure", async () => {
      const { view, finish, submit, openPanel } = await startRequest();
      await view.setActiveFile(fileB);
      await view.setActiveFile(fileA);
      openPanel();
      expect(submit().disabled).toBe(true);
      finish(err("E204_PROVIDER_ERROR", "生成失败"));
      await vi.waitFor(() => expect(view.contentEl.textContent).toContain("生成失败"));
      expect(submit().disabled).toBe(false);
      expect(noticeMessages).toHaveLength(0);
      await view.onClose();
    });

    it("clears busy state and surfaces inline error when generation throws unexpectedly", async () => {
      const { port } = createMockWorkbenchPort();
      vi.mocked(port.getVerifyIssues).mockResolvedValue([
        { index: 1, line: 10, title: "术语", checked: false, rawBlock: "术语" },
      ]);
      vi.mocked(port[action]).mockRejectedValueOnce(new Error("意外异常"));
      const view = new WorkbenchView(new WorkspaceLeaf(), port);
      await view.onOpen();
      await view.setActiveFile(fileA);
      if (action === "generateRevise") {
        Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === "局部修订")!.click();
        const area = view.contentEl.querySelector<HTMLTextAreaElement>("textarea.cr-revise-input")!;
        area.value = "修正术语";
        area.dispatchEvent(new Event("input"));
      }
      const submit = () => view.contentEl.querySelector<HTMLButtonElement>(`${panel} button.mod-cta`)!;
      submit().click();
      await vi.waitFor(() => expect(view.contentEl.textContent).toContain("意外异常"));
      expect(submit().disabled).toBe(false);
      await view.onClose();
    });
  });

  it("requires confirmation when retrying uncertain tasks and shows verify issues", async () => {
    const mock = createMockWorkbenchPort();
    const file = makeFile("C-知识库/3-理论/核查笔记.md");
    const issues: VerifyIssue[] = [
      { index: 0, line: 10, title: "公式符号不一致", checked: false, rawBlock: "- [ ] 公式符号不一致" },
    ];
    vi.mocked(mock.port.getVerifyIssues).mockResolvedValue(issues);

    const uncertainTask: TaskRecord = {
      id: "t-uncertain",
      workflowId: "w1",
      nodeId: "n1",
      stageId: "core",
      queueOrder: 1,
      noteTitle: "测试笔记",
      state: "interrupted",
      createdAt: 1,
      updatedAt: 2,
      attempt: 1,
      error: {
        code: "E206_PROVIDER_REQUEST_UNCERTAIN",
        message: "连接中断",
        kind: "uncertain",
        upstreamStatus: 504,
      },
    };
    mock.setQueue({ paused: false, tasks: [uncertainTask] });

    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();
    await view.setActiveFile(file);

    expect(view.contentEl.textContent).toContain("公式符号不一致");
    const titleBtn = view.contentEl.querySelector<HTMLButtonElement>(".cr-verify-issue__title")!;
    titleBtn.click();
    expect(mock.port.jumpToVerifyIssue).toHaveBeenCalledWith(file, issues[0]);

    const retryBtn = Array.from(view.contentEl.querySelectorAll("button")).find(
      (b) => b.textContent === "重试",
    )!;
    retryBtn.click();

    expect(document.body.textContent).toContain("确认重新发送未知请求");
    const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "确认重发",
    )!;
    confirmBtn.click();
    expect(mock.port.retryTask).toHaveBeenCalledWith("t-uncertain", true);
    await view.onClose();
  });

  it("opens expand panel on first click even if same active file re-emits, and supports select-all and per-type selection", async () => {
    const mock = createMockWorkbenchPort();
    const file = makeFile("C-知识库/1-领域/化学 (Chemistry).md");
    vi.mocked(mock.port.getExpandCandidates).mockResolvedValue(
      ok([
        { name: { chinese: "无机化学", english: "Inorganic Chemistry" }, type: "domain", coreDefinition: "", source: "hierarchical-expand", parents: [], exists: false },
        { name: { chinese: "有机化学", english: "Organic Chemistry" }, type: "domain", coreDefinition: "", source: "hierarchical-expand", parents: [], exists: true },
        { name: { chinese: "化学键的本质", english: "Nature of the Chemical Bond" }, type: "issue", coreDefinition: "", source: "hierarchical-expand", parents: [], exists: false },
      ]),
    );

    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();
    await view.setActiveFile(file);

    // 模拟从编辑区点击侧栏时 Obsidian 在 mousedown 再次推送同一文件：按钮 DOM 不应被销毁重绘。
    const expandBtnBefore = Array.from(view.contentEl.querySelectorAll("button")).find(
      (b) => b.textContent === "拓展笔记",
    )!;
    await view.setActiveFile(file);
    const expandBtnAfter = Array.from(view.contentEl.querySelectorAll("button")).find(
      (b) => b.textContent === "拓展笔记",
    )!;
    expect(expandBtnAfter).toBe(expandBtnBefore);

    // 单击一次即展开拓展面板并加载候选
    expandBtnAfter.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(view.contentEl.querySelector(".cr-expand-panel")).not.toBeNull();

    // 点击「全选」仅选中可操作的 2 项（跳过已存在的有机化学）
    const selectAllBtn = view.contentEl.querySelector<HTMLButtonElement>('[data-expand-select="all"]')!;
    expect(selectAllBtn.textContent).toBe("全选");
    selectAllBtn.click();
    expect(view.contentEl.textContent).toContain("创建选中（2）");
    expect(view.contentEl.querySelector<HTMLButtonElement>('[data-expand-select="all"]')!.textContent).toBe("取消全选");

    // 取消全选后按类型快选「议题（1）」
    view.contentEl.querySelector<HTMLButtonElement>('[data-expand-select="all"]')!.click();
    expect(view.contentEl.textContent).toContain("已选 0 / 2");
    view.contentEl.querySelector<HTMLButtonElement>('[data-expand-select-type="issue"]')!.click();
    expect(view.contentEl.textContent).toContain("创建选中（1）");
    await view.onClose();
  });

  it("separates running and pending tasks in queue filter tabs", async () => {
    const mock = createMockWorkbenchPort();
    mock.setQueue({
      paused: false,
      tasks: [
        { id: "t-run", workflowId: "w1", nodeId: "n1", stageId: "core", queueOrder: 1, noteTitle: "运行任务", state: "running", createdAt: 1, updatedAt: 1, attempt: 1 },
        { id: "t-pend", workflowId: "w2", nodeId: "n2", stageId: "core", queueOrder: 2, noteTitle: "排队任务", state: "pending", createdAt: 2, updatedAt: 2, attempt: 0 },
        { id: "t-fail", workflowId: "w3", nodeId: "n3", stageId: "core", queueOrder: 3, noteTitle: "失败任务", state: "failed", createdAt: 3, updatedAt: 3, attempt: 1 },
      ],
    });
    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();

    const clickTab = (label: string) => {
      const btn = Array.from(view.contentEl.querySelectorAll<HTMLButtonElement>(".cr-tab")).find((b) => b.textContent === label)!;
      btn.click();
    };
    const visibleIds = () => Array.from(view.contentEl.querySelectorAll<HTMLElement>(".cr-task-row")).map((el) => el.dataset.taskId);

    expect(visibleIds()).toEqual(["t-run", "t-pend", "t-fail"]);
    clickTab("进行中");
    expect(visibleIds()).toEqual(["t-run"]);
    clickTab("排队中");
    expect(visibleIds()).toEqual(["t-pend"]);
    clickTab("失败");
    expect(visibleIds()).toEqual(["t-fail"]);
    await view.onClose();
  });

  it("renders paused-stage resume controls even when the queue is collapsed", async () => {
    const mock = createMockWorkbenchPort();
    mock.setQueue({
      paused: false,
      pausedStages: ["core", "tag"],
      tasks: [
        { id: "t-core", workflowId: "w1", nodeId: "n1", stageId: "core", queueOrder: 1, noteTitle: "笔记A", state: "pending", createdAt: 1, updatedAt: 1, attempt: 1 },
        { id: "t-tag", workflowId: "w2", nodeId: "n2", stageId: "tag", queueOrder: 2, noteTitle: "笔记B", state: "pending", createdAt: 2, updatedAt: 2, attempt: 1 },
      ],
    });
    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();

    // 收起任务队列
    view.contentEl.querySelector<HTMLButtonElement>(".cr-section-toggle")!.click();
    expect(view.contentEl.querySelector(".cr-queue-list")).toBeNull();
    const banner = view.contentEl.querySelector(".cr-queue-paused-stages");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("恢复撰写核心");
    expect(banner?.textContent).toContain("恢复生成标签");
    expect(banner?.textContent).toContain("恢复全部");

    banner!.querySelector<HTMLButtonElement>('[data-resume-stage="core"]')!.click();
    expect(mock.port.resumeStage).toHaveBeenCalledWith("core");

    // 单阶段暂停时只显示该阶段恢复按钮，不显示「恢复全部」
    expect(view.contentEl.querySelector('[data-resume-stage="all"]')).toBeNull();

    // 重新设为两阶段暂停，点击「恢复全部」调用 resumeQueue
    mock.setQueue({
      paused: false,
      pausedStages: ["core", "tag"],
      tasks: [],
    });
    view.contentEl.querySelector<HTMLButtonElement>('[data-resume-stage="all"]')!.click();
    expect(mock.port.resumeQueue).toHaveBeenCalledTimes(1);
    await view.onClose();
  });

  it("groups duplicates into likely/cross/sibling tabs, filters by type, opens notes, and batch-dismisses", async () => {
    const mock = createMockWorkbenchPort();
    mock.setDuplicates([
      {
        ...makePairView(),
        pair: { id: "p-likely", nodeIdA: "a1", nodeIdB: "b1", type: "domain", similarity: 0.95, status: "pending" },
        nameA: "基础数学 (Pure Mathematics)",
        nameB: "纯粹数学 (Pure Mathematics)",
        pathA: "C-知识库/1-领域/基础数学.md",
        pathB: "C-知识库/1-领域/纯粹数学.md",
        parentsA: ["数学"],
        parentsB: ["数学"],
        category: "likely-duplicate",
        lexicalDuplicate: true,
      },
      {
        ...makePairView(),
        pair: { id: "p-cross", nodeIdA: "a2", nodeIdB: "b2", type: "domain", similarity: 0.84, status: "pending" },
        nameA: "软物质物理学 (Soft Matter Physics)",
        nameB: "软物质化学 (Soft Matter Chemistry)",
        pathA: "C-知识库/1-领域/软物质物理学.md",
        pathB: "C-知识库/1-领域/软物质化学.md",
        parentsA: ["凝聚态物理学"],
        parentsB: ["材料化学"],
        category: "cross-branch",
        lexicalDuplicate: false,
      },
      {
        ...makePairView(),
        pair: { id: "p-sib-1", nodeIdA: "a3", nodeIdB: "b3", type: "theory", similarity: 0.90, status: "pending" },
        nameA: "单弯结模型 (Single-Kink Model)",
        nameB: "双弯结模型 (Double-Kink Model)",
        pathA: "C-知识库/3-理论/单弯结模型.md",
        pathB: "C-知识库/3-理论/双弯结模型.md",
        parentsA: ["Matthews–Blakeslee 力平衡理论"],
        parentsB: ["Matthews–Blakeslee 力平衡理论"],
        category: "same-parent",
        lexicalDuplicate: false,
      },
    ]);

    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();

    // 默认落在「疑似重复」页签并标注「重名」
    const visibleIds = () => Array.from(view.contentEl.querySelectorAll<HTMLElement>(".cr-dup-card")).map((el) => el.dataset.pairId);
    expect(visibleIds()).toEqual(["p-likely"]);
    expect(view.contentEl.querySelector(".cr-dup-card")?.textContent).toContain("重名");

    // 点击标题打开对应笔记
    view.contentEl.querySelector<HTMLButtonElement>(".cr-dup-card__link")!.click();
    expect(mock.port.openFile).toHaveBeenCalledWith("C-知识库/1-领域/基础数学.md");

    // 切换至「同父并列」页签并确认批量忽略
    view.contentEl.querySelector<HTMLButtonElement>('[data-dup-tab="sibling"]')!.click();
    expect(visibleIds()).toEqual(["p-sib-1"]);
    view.contentEl.querySelector<HTMLButtonElement>('[data-dup-batch-dismiss="1"]')!.click();
    expect(document.body.textContent).toContain("确认批量忽略");
    const confirmBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "确认忽略")!;
    confirmBtn.click();
    await Promise.resolve();
    expect(mock.port.dismissDuplicates).toHaveBeenCalledWith(["p-sib-1"]);

    // 切换至「全部」并按类型筛选「理论」
    view.contentEl.querySelector<HTMLButtonElement>('[data-dup-tab="all"]')!.click();
    expect(visibleIds()).toHaveLength(3);
    const select = view.contentEl.querySelector<HTMLSelectElement>(".cr-dup-type-select")!;
    select.value = "theory";
    select.dispatchEvent(new Event("change"));
    expect(visibleIds()).toEqual(["p-sib-1"]);
    await view.onClose();
  });

  it("flags missing English names in expand candidates and lets users fill them inline before creating", async () => {
    const mock = createMockWorkbenchPort();
    const file = makeFile("C-知识库/3-理论/测试理论.md");
    vi.mocked(mock.port.getExpandCandidates).mockResolvedValueOnce(ok([
      {
        name: { chinese: "线张力拖曳", english: "" },
        type: "mechanism",
        coreDefinition: "",
        source: "hierarchical-expand",
        parents: ["[[测试理论]]"],
        exists: false,
      },
    ]));

    const view = new WorkbenchView(new WorkspaceLeaf(), mock.port);
    await view.onOpen();
    await view.setActiveFile(file);
    Array.from(view.contentEl.querySelectorAll("button")).find((b) => b.textContent === "拓展笔记")!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(view.contentEl.textContent).toContain("缺英文名");
    const enInput = view.contentEl.querySelector<HTMLInputElement>('[data-expand-en-idx="0"]')!;
    enInput.value = "Line Tension Drag";
    enInput.dispatchEvent(new Event("input"));

    view.contentEl.querySelector<HTMLButtonElement>('[data-expand-select="all"]')!.click();
    const createBtn = Array.from(view.contentEl.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("创建选中"),
    )!;
    createBtn.click();
    await Promise.resolve();

    expect(mock.port.confirmExpand).toHaveBeenCalledWith([
      expect.objectContaining({
        name: { chinese: "线张力拖曳", english: "Line Tension Drag" },
      }),
    ]);
    await view.onClose();
  });
});

describe("CRSettingsTab", () => {
  it("renders standard Setting sections, edits providers, routes tasks, and exports redacted JSON", async () => {
    const mock = createMockSettingsPort();
    const initial = createDefaultSettings();
    initial.defaultProviderId = "openai";
    initial.providers = {
      openai: {
        apiKey: "sk-secret-123",
        baseUrl: "https://api.openai.com/v1",
        apiFormat: "openai-chat-completions",
        embeddingApiFormat: "openai-embeddings",
        defaultChatModel: "gpt-4o",
        defaultEmbedModel: "text-embedding-3-small",
        enabled: true,
      },
    };
    mock.setSettings(initial);

    const tab = new CRSettingsTab(new App(), {} as Plugin, mock.port);
    tab.display();

    expect(tab.containerEl.textContent).toContain("模型服务");
    expect(tab.containerEl.textContent).toContain("任务模型路由");
    expect(tab.containerEl.textContent).toContain("目录与记忆卡片");
    expect(tab.containerEl.textContent).toContain("索引与重复检测");
    expect(tab.containerEl.textContent).toContain("执行与高级");
    expect(tab.containerEl.textContent).toContain("维护与备份");

    // 导出脱敏 JSON 弹窗
    const exportBtn = Array.from(tab.containerEl.querySelectorAll("button")).find(
      (b) => b.textContent === "导出",
    )!;
    exportBtn.click();
    expect(document.body.textContent).toContain("导出公开设置（已脱敏 API Key）");
    expect(document.body.textContent).not.toContain("sk-secret-123");
    Array.from(document.body.querySelectorAll("button"))
      .find((b) => b.textContent === "关闭")
      ?.click();

    // 触发备份并重置二次确认弹窗
    const resetBtn = Array.from(tab.containerEl.querySelectorAll("button")).find(
      (b) => b.textContent === "备份并重置",
    )!;
    resetBtn.click();
    expect(document.body.textContent).toContain("确认备份并重置运行数据");
    Array.from(document.body.querySelectorAll("button"))
      .find((b) => b.textContent === "确认备份并重置")
      ?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.port.backupAndReset).toHaveBeenCalledTimes(1);

    // 扫描向量状态
    const scanBtn = Array.from(tab.containerEl.querySelectorAll("button")).find(
      (b) => b.textContent === "扫描状态",
    )!;
    scanBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(tab.containerEl.textContent).toContain("已索引 12 条");
  });

  it("opens TaskOverrideModal and persists tri-state parameter overrides", async () => {
    const mock = createMockSettingsPort();
    const tab = new CRSettingsTab(new App(), {} as Plugin, mock.port);
    tab.display();

    const paramBtn = Array.from(tab.containerEl.querySelectorAll("button")).find(
      (b) => b.textContent === "参数",
    )!;
    paramBtn.click();

    expect(document.body.textContent).toContain("参数覆盖");
    const firstModeSelect = document.body.querySelector<HTMLSelectElement>(
      ".cr-override-modal select",
    )!;
    firstModeSelect.value = "omit";
    firstModeSelect.dispatchEvent(new Event("change"));

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "保存覆盖",
    )!;
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.getSettings().taskModels.define.parameters?.temperature).toBeNull();
  });

  it("opens ProviderEditorModal to add a provider and run probe", async () => {
    const mock = createMockSettingsPort();
    const tab = new CRSettingsTab(new App(), {} as Plugin, mock.port);
    tab.display();

    const addBtn = Array.from(tab.containerEl.querySelectorAll("button")).find(
      (b) => b.textContent === "添加服务",
    )!;
    addBtn.click();

    expect(document.body.textContent).toContain("添加模型服务");
    const idInput = document.body.querySelector<HTMLInputElement>(
      '.cr-provider-modal input[placeholder="openai"]',
    )!;
    idInput.value = "gemini";
    idInput.dispatchEvent(new Event("input"));

    const probeBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".cr-provider-modal button")).find(
      (b) => b.textContent === "测试连接",
    )!;
    probeBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.port.probeProvider).toHaveBeenCalledTimes(1);

    const saveBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".cr-provider-modal button")).find(
      (b) => b.textContent === "保存",
    )!;
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.getSettings().providers.gemini).toBeDefined();
    expect(mock.getSettings().defaultProviderId).toBe("gemini");
  });
});
