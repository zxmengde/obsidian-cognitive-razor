/**
 * Cognitive Razor 插件宿主入口（纯 Obsidian 原生架构）。
 * 保持极薄：立即注册设置页、视图、状态栏、命令与右键菜单，业务运行时按需懒启动。
 */

import { Notice, Plugin, TFile } from "obsidian";
import { PluginRuntime, runBackupAndReset } from "./src/runtime";
import { SettingsStore } from "./src/storage";
import {
  CRSettingsTab,
  QuickCreateModal,
  StatusBarController,
  VIEW_TYPE_CR_WORKBENCH,
  WorkbenchView,
} from "./src/views";

export default class CognitiveRazorPlugin extends Plugin {
  private settingsStore!: SettingsStore;
  private runtime: PluginRuntime | undefined;
  private runtimePromise: Promise<PluginRuntime> | undefined;
  private statusBar: StatusBarController | undefined;
  private unloading = false;
  private resetting = false;

  async onload(): Promise<void> {
    this.unloading = false;
    this.settingsStore = new SettingsStore(this);
    const loaded = await this.settingsStore.loadSettings();
    if (!loaded.ok) {
      new Notice(`Cognitive Razor 设置加载失败：${loaded.error.message}`);
    }

    const rt = await this.ensureRuntime();

    this.addSettingTab(new CRSettingsTab(this.app, this, rt.createSettingsPort()));
    this.registerView(
      VIEW_TYPE_CR_WORKBENCH,
      (leaf) => new WorkbenchView(leaf, rt.createWorkbenchPort()),
    );

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new StatusBarController(statusBarEl, rt.createWorkbenchPort(), () => {
      void this.openWorkbench();
    });

    this.registerCommands(rt);
    this.registerEditorContextMenu(rt);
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

  private async disposeRuntime(): Promise<void> {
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
      return await runBackupAndReset(
        this.app,
        this.manifest.dir ?? "",
        this.settingsStore,
        () => this.disposeRuntime(),
      );
    } finally {
      this.resetting = false;
    }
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

  private registerCommands(rt: PluginRuntime): void {
    const wbPort = rt.createWorkbenchPort();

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
        if (!file || !rt.notesStore.getCruidByPath(file.path)) return false;
        if (!checking) {
          void this.openWorkbench();
        }
        return true;
      },
    });

    this.addCommand({
      id: "verify-current-note",
      name: "核查当前笔记",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !rt.notesStore.getCruidByPath(file.path)) return false;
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
        if (!file || !rt.notesStore.getCruidByPath(file.path)) return false;
        if (!checking) {
          void wbPort.startCards(file).then((res) => {
            new Notice(res.ok ? `已入队「${file.basename}」记忆卡片生成` : `生成卡片失败：${res.error.message}`);
          });
        }
        return true;
      },
    });
  }

  private registerEditorContextMenu(rt: PluginRuntime): void {
    const wbPort = rt.createWorkbenchPort();
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || !rt.notesStore.getCruidByPath(file.path)) return;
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
