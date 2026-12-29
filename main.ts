/**
 * Cognitive Razor 插件宿主入口（纯 Obsidian 原生架构）。
 * 保持极薄：同步注册设置页、视图、状态栏、命令与右键菜单，使用动态代理端口委托至当前
 * PluginRuntime，避免阻塞启动且在备份重置后自动重连新运行时。
 */

import { Notice, Plugin, TFile } from "obsidian";
import { PluginRuntime, runBackupAndReset } from "./src/runtime";
import type { QueueSnapshot } from "./src/shared/types";
import { err, ok } from "./src/shared/utils";
import { SettingsStore } from "./src/storage";
import {
  CRSettingsTab,
  QuickCreateModal,
  StatusBarController,
  VIEW_TYPE_CR_WORKBENCH,
  WorkbenchView,
  type SettingsPort,
  type WorkbenchPort,
} from "./src/views";

export default class CognitiveRazorPlugin extends Plugin {
  private settingsStore!: SettingsStore;
  private runtime: PluginRuntime | undefined;
  private runtimePromise: Promise<PluginRuntime> | undefined;
  private statusBar: StatusBarController | undefined;
  private unloading = false;
  private resetting = false;

  /** 运行时生命周期重建后仍保持有效的动态订阅集合。 */
  private readonly queueListeners = new Set<(snap: QueueSnapshot) => void>();
  private readonly dupListeners = new Set<() => void>();
  private readonly noteListeners = new Set<() => void>();
  private readonly settingsListeners = new Set<() => void>();
  private runtimeBridgeUnsubs: Array<() => void> = [];

  async onload(): Promise<void> {
    this.unloading = false;
    this.settingsStore = new SettingsStore(this);
    const loaded = await this.settingsStore.loadSettings();
    if (!loaded.ok) {
      new Notice(`Cognitive Razor 设置加载失败：${loaded.error.message}`);
    }

    const settingsPort = this.createDynamicSettingsPort();
    const workbenchPort = this.createDynamicWorkbenchPort();

    this.addSettingTab(new CRSettingsTab(this.app, this, settingsPort));
    this.registerView(
      VIEW_TYPE_CR_WORKBENCH,
      (leaf) => new WorkbenchView(leaf, workbenchPort),
    );

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new StatusBarController(statusBarEl, workbenchPort, () => {
      void this.openWorkbench();
    });

    this.registerCommands(workbenchPort);
    this.registerEditorContextMenu(workbenchPort);

    // 异步启动业务运行时，不阻塞 Obsidian 启动；启动失败仍保留设置页与备份重置入口。
    void this.ensureRuntime().catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      new Notice(`Cognitive Razor 运行时初始化失败：${msg}`);
    });
  }

  async onExternalSettingsChange(): Promise<void> {
    const res = await this.settingsStore.loadSettings();
    if (!res.ok) {
      new Notice(`Cognitive Razor 外部设置格式无效：${res.error.message}`);
    }
  }

  async onunload(): Promise<void> {
    this.unloading = true;
    this.statusBar?.dispose();
    this.statusBar = undefined;
    this.queueListeners.clear();
    this.dupListeners.clear();
    this.noteListeners.clear();
    this.settingsListeners.clear();
    await this.disposeRuntime();
  }

  async ensureRuntime(): Promise<PluginRuntime> {
    if (this.runtime?.isReady) return this.runtime;
    if (this.runtimePromise) return this.runtimePromise;
    if (this.unloading) throw new Error("插件正在卸载");
    if (this.resetting) throw new Error("插件正在重置运行数据");

    const runtime = new PluginRuntime(this.app, this.manifest.dir ?? "", this.settingsStore, {
      onResetRequest: () => this.backupAndResetRuntime(),
      onOpenSettings: () => this.openSettingsTab(),
    });

    const ref: { promise?: Promise<PluginRuntime> } = {};
    const promise = (async () => {
      try {
        await runtime.start();
        if (this.unloading || this.resetting) {
          throw new Error(this.unloading ? "插件正在卸载" : "插件正在重置运行数据");
        }
        this.runtime = runtime;
        this.attachRuntimeBridges(runtime);
        return runtime;
      } catch (error) {
        await runtime.dispose();
        throw error;
      } finally {
        if (this.runtimePromise === ref.promise) {
          this.runtimePromise = undefined;
        }
      }
    })();

    ref.promise = promise;
    this.runtimePromise = promise;
    return promise;
  }

  private attachRuntimeBridges(rt: PluginRuntime): void {
    this.detachRuntimeBridges();
    const wb = rt.createWorkbenchPort();
    this.runtimeBridgeUnsubs = [
      wb.subscribeQueue((snap) => {
        for (const fn of this.queueListeners) fn(snap);
      }),
      wb.subscribeDuplicates(() => {
        for (const fn of this.dupListeners) fn();
      }),
      wb.subscribeNotesChange ? wb.subscribeNotesChange(() => {
        for (const fn of this.noteListeners) fn();
      }) : () => {},
      this.settingsStore.subscribe(() => {
        for (const fn of this.settingsListeners) fn();
      }),
    ];
    // 新运行时就绪后立刻同步一次界面与状态栏快照。
    const snap = wb.getQueueSnapshot();
    for (const fn of this.queueListeners) fn(snap);
    for (const fn of this.dupListeners) fn();
    for (const fn of this.noteListeners) fn();
    for (const fn of this.settingsListeners) fn();
  }

  private detachRuntimeBridges(): void {
    for (const unsub of this.runtimeBridgeUnsubs) {
      try { unsub(); } catch { /* ignore */ }
    }
    this.runtimeBridgeUnsubs = [];
  }

  private async disposeRuntime(): Promise<void> {
    this.detachRuntimeBridges();
    const pending = this.runtimePromise;
    let rt = this.runtime;
    if (!rt && pending) {
      try { rt = await pending; } catch { rt = undefined; }
    }
    if (rt) {
      await rt.dispose();
    }
    this.runtime = undefined;
    this.runtimePromise = undefined;
  }

  private async backupAndResetRuntime() {
    this.resetting = true;
    try {
      this.app.workspace.detachLeavesOfType(VIEW_TYPE_CR_WORKBENCH);
      const res = await runBackupAndReset(
        this.app,
        this.manifest.dir ?? "",
        this.settingsStore,
        () => this.disposeRuntime(),
      );
      return res;
    } finally {
      this.resetting = false;
      if (!this.unloading) {
        void this.ensureRuntime().catch(() => undefined);
      }
    }
  }

  private createDynamicSettingsPort(): SettingsPort {
    const withSettingsPort = async <T>(fn: (p: SettingsPort) => Promise<T>): Promise<T> => {
      const rt = await this.ensureRuntime();
      return fn(rt.createSettingsPort());
    };
    return {
      getSettings: () => this.settingsStore.getSettings(),
      updateSettings: (patch) => this.settingsStore.updateSettings(patch),
      replaceSettings: (next) => this.settingsStore.replaceSettings(next),
      subscribeSettings: (listener) => this.settingsStore.subscribe(listener),
      probeProvider: (provider, modelOverride) => withSettingsPort((p) => p.probeProvider(provider, modelOverride)),
      exportPublicSettings: () => this.settingsStore.exportPublicSettings(),
      backupAndReset: () => this.backupAndResetRuntime(),
      scanVectorMaintenance: () => withSettingsPort((p) => p.scanVectorMaintenance()),
      rebuildVectors: () => withSettingsPort((p) => p.rebuildVectors()),
      backfillVectors: () => withSettingsPort((p) => p.backfillVectors()),
      cleanupLegacyVectors: () => withSettingsPort((p) => p.cleanupLegacyVectors()),
      reindexSingleNote: (notePath) => withSettingsPort((p) => p.reindexSingleNote(notePath)),
    };
  }

  private createDynamicWorkbenchPort(): WorkbenchPort {
    const syncPort = (): WorkbenchPort | null => (this.runtime?.isReady ? this.runtime.createWorkbenchPort() : null);
    const asyncPort = async (): Promise<WorkbenchPort> => (await this.ensureRuntime()).createWorkbenchPort();

    return {
      defineConcept: async (input, signal) => (await asyncPort()).defineConcept(input, signal),
      confirmCreate: async (concept) => (await asyncPort()).confirmCreate(concept),

      getActiveFile: () => this.app.workspace.getActiveFile(),
      getNoteInfo: async (file) => (await asyncPort()).getNoteInfo(file),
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
      subscribeNotesChange: (listener) => {
        this.noteListeners.add(listener);
        return () => { this.noteListeners.delete(listener); };
      },
      subscribeSettings: (listener) => {
        this.settingsListeners.add(listener);
        return () => { this.settingsListeners.delete(listener); };
      },
      openFile: async (filePath) => { await this.app.workspace.openLinkText(filePath, "", false); },
      openSettings: () => this.openSettingsTab(),

      getExpandCandidates: async (file) => (await asyncPort()).getExpandCandidates(file),
      confirmExpand: async (candidates) => (await asyncPort()).confirmExpand(candidates),

      getVerifyIssues: async (file) => (await asyncPort()).getVerifyIssues(file),
      toggleVerifyIssue: async (file, idx, checked) => (await asyncPort()).toggleVerifyIssue(file, idx, checked),
      jumpToVerifyIssue: async (file, issue) => {
        const p = await asyncPort();
        await p.jumpToVerifyIssue?.(file, issue);
      },
      generateVerifyFix: async (file, issues) => (await asyncPort()).generateVerifyFix(file, issues),
      generateRevise: async (file, instruction) => (await asyncPort()).generateRevise(file, instruction),
      applyPatches: async (file, expectedRaw, items, markVerifyIndices) =>
        (await asyncPort()).applyPatches(file, expectedRaw, items, markVerifyIndices),
      startVerify: async (file) => (await asyncPort()).startVerify(file),
      startCards: async (file) => (await asyncPort()).startCards(file),

      getQueueSnapshot: () => syncPort()?.getQueueSnapshot() ?? { paused: false, pausedStages: [], tasks: [] },
      subscribeQueue: (listener) => {
        this.queueListeners.add(listener);
        return () => { this.queueListeners.delete(listener); };
      },
      pauseQueue: async () => { await (await asyncPort()).pauseQueue(); },
      resumeQueue: async () => { await (await asyncPort()).resumeQueue(); },
      resumeStage: async (stageId) => { await (await asyncPort()).resumeStage?.(stageId); },
      cancelTask: async (id) => (await asyncPort()).cancelTask(id),
      retryTask: async (id, confirmUncertain) => (await asyncPort()).retryTask(id, confirmUncertain),
      retryAllFailed: async () => (await asyncPort()).retryAllFailed(),
      removeTask: async (id) => (await asyncPort()).removeTask(id),
      clearTerminalTasks: async () => (await asyncPort()).clearTerminalTasks(),

      getPendingDuplicates: () => syncPort()?.getPendingDuplicates() ?? [],
      subscribeDuplicates: (listener) => {
        this.dupListeners.add(listener);
        return () => { this.dupListeners.delete(listener); };
      },
      dismissDuplicate: async (pairId) => (await asyncPort()).dismissDuplicate(pairId),
      dismissDuplicates: async (pairIds) => (await asyncPort()).dismissDuplicates?.(pairIds) ?? ok(0),
      previewMergeImpact: async (pairId, canonicalNodeId) => (await asyncPort()).previewMergeImpact(pairId, canonicalNodeId),
      startMergeDraft: async (pairId, canonicalNodeId) => (await asyncPort()).startMergeDraft(pairId, canonicalNodeId),
      getMergeDraft: (pairId) => syncPort()?.getMergeDraft(pairId) ?? { state: "idle" },
      analyzeMergeReview: (sourceContent, draftBody) =>
        syncPort()?.analyzeMergeReview(sourceContent, draftBody) ?? { lines: [], missingLines: 0, missingFacts: [] },
      confirmMerge: async (pairId, preview, editedDraft, onPhase) =>
        (await asyncPort()).confirmMerge(pairId, preview, editedDraft, onPhase),
      getRecoveryOperations: () => syncPort()?.getRecoveryOperations() ?? [],
      resumeMerge: async (operationId) => (await asyncPort()).resumeMerge(operationId),
      discardRecovery: async (operationId) => (await asyncPort()).discardRecovery(operationId),

      getTaskAvailability: (taskType) => {
        const p = syncPort();
        if (p) return p.getTaskAvailability(taskType);
        return { available: false, reason: "插件运行时正在初始化…" };
      },
    };
  }

  private openSettingsTab(): void {
    const settingApi = (this.app as unknown as {
      setting?: { open(): void; openTabById(id: string): void };
    }).setting;
    settingApi?.open();
    settingApi?.openTabById(this.manifest.id);
  }

  async openWorkbench(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_CR_WORKBENCH);
    if (existing.length > 0) {
      workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice("无法创建 Cognitive Razor 工作台视图");
      return;
    }
    await leaf.setViewState({ type: VIEW_TYPE_CR_WORKBENCH, active: true });
    workspace.revealLeaf(leaf);
  }

  private isKnowledgeNote(file: TFile | null): boolean {
    if (!file) return false;
    if (this.runtime?.isReady) {
      return Boolean(this.runtime.notesStore.getCruidByPath(file.path));
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return typeof fm?.cruid === "string" && fm.cruid.trim().length > 0;
  }

  private registerCommands(wbPort: WorkbenchPort): void {
    this.addCommand({
      id: "open-workbench",
      name: "打开工作台",
      callback: () => { void this.openWorkbench(); },
    });

    this.addCommand({
      id: "quick-create",
      name: "快速新建概念",
      callback: () => { new QuickCreateModal(this.app, wbPort).open(); },
    });

    this.addCommand({
      id: "expand-current-note",
      name: "拓展当前笔记",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!this.isKnowledgeNote(file)) return false;
        if (!checking) void this.openWorkbench();
        return true;
      },
    });

    this.addCommand({
      id: "verify-current-note",
      name: "核查当前笔记",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isKnowledgeNote(file)) return false;
        if (!checking) {
          void wbPort.startVerify(file).then((res) => {
            new Notice(res.ok ? `已开始核查「${file.basename}」` : `核查失败：${res.error.message}`);
          });
        }
        return true;
      },
    });

    this.addCommand({
      id: "generate-cards",
      name: "生成记忆卡片",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isKnowledgeNote(file)) return false;
        if (!checking) {
          void wbPort.startCards(file).then((res) => {
            new Notice(res.ok ? `已入队「${file.basename}」记忆卡片生成` : `生成卡片失败：${res.error.message}`);
          });
        }
        return true;
      },
    });
  }

  private registerEditorContextMenu(wbPort: WorkbenchPort): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || !this.isKnowledgeNote(file)) return;
        menu.addSeparator();
        menu.addItem((item) =>
          item.setTitle("Cognitive Razor：事实核查").setIcon("check-circle").onClick(() => {
            void wbPort.startVerify(file).then((res) => {
              new Notice(res.ok ? `已开始核查「${file.basename}」` : `核查失败：${res.error.message}`);
            });
          }),
        );
        menu.addItem((item) =>
          item.setTitle("Cognitive Razor：生成记忆卡片").setIcon("layers").onClick(() => {
            void wbPort.startCards(file).then((res) => {
              new Notice(res.ok ? `已入队「${file.basename}」记忆卡片生成` : `生成卡片失败：${res.error.message}`);
            });
          }),
        );
      }),
    );
  }
}

export { err };
