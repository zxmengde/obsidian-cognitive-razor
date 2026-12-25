/**
 * Cognitive Razor 原生设置页（基于标准 PluginSettingTab + new Setting()）。
 * 不依赖 Svelte，也不依赖 Obsidian 内部私有声明式钩子。
 */

import { type App, Modal, Notice, PluginSettingTab, Setting, type Plugin } from "obsidian";
import { CR_TYPE_LABELS, TASK_TYPE_LABELS } from "../shared/stages";
import {
  CR_TYPES,
  DEFAULT_ENDPOINTS,
  DEFAULT_MODEL_CAPABILITIES,
  SERVICE_TIERS,
  type EmbeddingApiFormat,
  type LogLevel,
  type ModelCapabilities,
  type ModelParameterOverrides,
  type ModelParameters,
  type PluginSettings,
  type ProviderApiFormat,
  type ProviderConfig,
  type ProviderProbeResult,
  type ServiceTier,
  type TaskType,
} from "../shared/types";
import type { SettingsPort } from "./port";

const TASK_TYPES: readonly TaskType[] = [
  "define",
  "tag",
  "write",
  "index",
  "verify",
  "merge",
  "cards",
];

const API_FORMAT_LABELS: Record<ProviderApiFormat, string> = {
  "openai-chat-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "gemini-generative-language": "Gemini Generate Content",
  "anthropic-messages": "Anthropic Messages",
  disabled: "禁用聊天",
};

const EMBED_FORMAT_LABELS: Record<EmbeddingApiFormat, string> = {
  "openai-embeddings": "OpenAI Embeddings",
  disabled: "禁用嵌入",
};

function formatProbeSummary(res: ProviderProbeResult): string {
  const chatPart = res.chat
    ? "聊天 ✓"
    : `聊天 ✗${res.chatError?.message ? `（${res.chatError.message}）` : ""}`;
  const embedPart = res.embedding
    ? `嵌入 ✓${res.embeddingProbe?.actualDimensions ? `（${res.embeddingProbe.actualDimensions} 维）` : ""}`
    : `嵌入 ✗${res.embeddingError?.message ? `（${res.embeddingError.message}）` : ""}`;
  return `${chatPart} · ${embedPart}`;
}

function createEmptyProvider(): ProviderConfig {
  return {
    apiKey: "",
    baseUrl: DEFAULT_ENDPOINTS["openai-chat-completions"],
    apiFormat: "openai-chat-completions",
    embeddingApiFormat: "openai-embeddings",
    defaultChatModel: "",
    defaultEmbedModel: "",
    enabled: true,
    capabilities: { ...DEFAULT_MODEL_CAPABILITIES },
    parameters: {},
  };
}

// ============================================================================
// 通用确认弹窗与导出弹窗
// ============================================================================

class SettingsConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly heading: string,
    private readonly description: string,
    private readonly confirmLabel: string,
    private readonly onConfirm: () => Promise<void> | void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-confirm-modal");
    this.titleEl.setText(this.heading);
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: this.description });

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan();
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const confirmBtn = actions.createEl("button", {
      cls: "mod-warning",
      text: this.confirmLabel,
      attr: { type: "button" },
    });
    confirmBtn.addEventListener("click", () => {
      this.close();
      void this.onConfirm();
    });
  }
}

class ExportJsonModal extends Modal {
  constructor(
    app: App,
    private readonly jsonText: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-export-modal");
    this.titleEl.setText("导出公开设置（已脱敏 API Key）");
    this.contentEl.empty();
    const textarea = this.contentEl.createEl("textarea", {
      cls: "cr-export-textarea",
      attr: { rows: "14", readonly: "true" },
    });
    textarea.value = this.jsonText;

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan({ cls: "cr-muted-hint", text: "不包含 API Key，可安全分享用于排查。" });
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const copyBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "复制 JSON",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard?.writeText(this.jsonText).then(
        () => new Notice("已复制到剪贴板"),
        () => new Notice("复制失败，请手动选中复制"),
      );
    });
    const closeBtn = actions.createEl("button", { text: "关闭", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());
  }
}

// ============================================================================
// 服务编辑弹窗
// ============================================================================

class ProviderEditorModal extends Modal {
  private providerId: string;
  private draft: ProviderConfig;
  private probeStatusEl: HTMLElement | null = null;
  private showKey = false;

  constructor(
    app: App,
    private readonly port: SettingsPort,
    private readonly existingId: string | null,
    initial: ProviderConfig | undefined,
    private readonly onSave: (id: string, config: ProviderConfig) => Promise<void>,
  ) {
    super(app);
    this.providerId = existingId ?? "";
    this.draft = initial
      ? {
          ...initial,
          capabilities: { ...DEFAULT_MODEL_CAPABILITIES, ...(initial.capabilities ?? {}) },
          parameters: { ...(initial.parameters ?? {}) },
        }
      : createEmptyProvider();
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-provider-modal");
    this.titleEl.setText(this.existingId ? `编辑服务：${this.existingId}` : "添加模型服务");
    this.render();
  }

  private render(): void {
    this.contentEl.empty();

    if (!this.existingId) {
      new Setting(this.contentEl)
        .setName("服务标识")
        .setDesc("唯一英文/数字标识，例如 openai、gemini。")
        .addText((text) =>
          text
            .setPlaceholder("openai")
            .setValue(this.providerId)
            .onChange((val) => {
              this.providerId = val.trim();
            }),
        );
    }

    new Setting(this.contentEl)
      .setName("启用服务")
      .addToggle((toggle) =>
        toggle.setValue(this.draft.enabled).onChange((val) => {
          this.draft.enabled = val;
        }),
      );

    new Setting(this.contentEl)
      .setName("聊天协议")
      .setDesc("按服务端真实接口显式选择，不按模型名称猜测。")
      .addDropdown((dd) =>
        dd
          .addOptions(API_FORMAT_LABELS)
          .setValue(this.draft.apiFormat)
          .onChange((val) => {
            const nextFormat = val as ProviderApiFormat;
            const prevDefault =
              this.draft.apiFormat !== "disabled" ? DEFAULT_ENDPOINTS[this.draft.apiFormat] : "";
            this.draft.apiFormat = nextFormat;
            if (
              nextFormat !== "disabled" &&
              (!this.draft.baseUrl || this.draft.baseUrl === prevDefault)
            ) {
              this.draft.baseUrl = DEFAULT_ENDPOINTS[nextFormat];
            }
            this.render();
          }),
      );

    if (this.draft.apiFormat !== "disabled") {
      new Setting(this.contentEl)
        .setName("Base URL")
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_ENDPOINTS[this.draft.apiFormat as Exclude<ProviderApiFormat, "disabled">])
            .setValue(this.draft.baseUrl ?? "")
            .onChange((val) => {
              this.draft.baseUrl = val.trim();
            }),
        );
    }

    new Setting(this.contentEl)
      .setName("API Key")
      .addText((text) => {
        text.inputEl.type = this.showKey ? "text" : "password";
        text
          .setPlaceholder("sk-...")
          .setValue(this.draft.apiKey)
          .onChange((val) => {
            this.draft.apiKey = val.trim();
          });
      })
      .addExtraButton((btn) =>
        btn
          .setIcon(this.showKey ? "eye-off" : "eye")
          .setTooltip(this.showKey ? "隐藏密钥" : "显示密钥")
          .onClick(() => {
            this.showKey = !this.showKey;
            this.render();
          }),
      );

    if (this.draft.apiFormat !== "disabled") {
      new Setting(this.contentEl)
        .setName("默认聊天模型")
        .addText((text) =>
          text
            .setPlaceholder("gpt-4o / gemini-2.5-pro / claude-sonnet")
            .setValue(this.draft.defaultChatModel)
            .onChange((val) => {
              this.draft.defaultChatModel = val.trim();
            }),
        );
    }

    new Setting(this.contentEl)
      .setName("嵌入协议")
      .addDropdown((dd) =>
        dd
          .addOptions(EMBED_FORMAT_LABELS)
          .setValue(this.draft.embeddingApiFormat)
          .onChange((val) => {
            this.draft.embeddingApiFormat = val as EmbeddingApiFormat;
            this.render();
          }),
      );

    if (this.draft.embeddingApiFormat !== "disabled") {
      new Setting(this.contentEl)
        .setName("默认嵌入模型")
        .addText((text) =>
          text
            .setPlaceholder("text-embedding-3-small")
            .setValue(this.draft.defaultEmbedModel)
            .onChange((val) => {
              this.draft.defaultEmbedModel = val.trim();
            }),
        );
    }

    // 能力开关
    this.contentEl.createEl("h4", { text: "模型能力" });
    const caps: ModelCapabilities = {
      ...DEFAULT_MODEL_CAPABILITIES,
      ...(this.draft.capabilities ?? {}),
    };
    const capItems: Array<{ key: keyof ModelCapabilities; label: string }> = [
      { key: "temperature", label: "支持 temperature" },
      { key: "topP", label: "支持 top_p" },
      { key: "reasoning", label: "支持思考/推理参数" },
      { key: "nativeWebSearch", label: "支持原生联网搜索" },
      { key: "promptCaching", label: "支持提示词缓存" },
      { key: "responseContinuation", label: "支持响应续接" },
    ];
    for (const item of capItems) {
      new Setting(this.contentEl).setName(item.label).addToggle((toggle) =>
        toggle.setValue(Boolean(caps[item.key])).onChange((val) => {
          this.draft.capabilities = { ...(this.draft.capabilities ?? {}), [item.key]: val };
        }),
      );
    }

    // 默认参数（按协议展示）
    this.contentEl.createEl("h4", { text: "默认参数（可选）" });
    const params: ModelParameters = { ...(this.draft.parameters ?? {}) };
    const setParam = <K extends keyof ModelParameters>(key: K, val: ModelParameters[K] | undefined) => {
      const next = { ...(this.draft.parameters ?? {}) };
      if (val === undefined) delete next[key];
      else next[key] = val;
      this.draft.parameters = next;
    };

    if (this.draft.apiFormat === "openai-chat-completions" || this.draft.apiFormat === "openai-responses") {
      new Setting(this.contentEl).setName("reasoning_effort").addText((t) =>
        t
          .setPlaceholder("low / medium / high")
          .setValue(params.reasoning_effort ?? "")
          .onChange((val) => setParam("reasoning_effort", val.trim() || undefined)),
      );
    }
    if (this.draft.apiFormat === "gemini-generative-language") {
      new Setting(this.contentEl).setName("thinkingLevel").addText((t) =>
        t
          .setPlaceholder("minimal / low / medium / high")
          .setValue(params.thinkingLevel ?? "")
          .onChange((val) => setParam("thinkingLevel", val.trim() || undefined)),
      );
    }
    if (this.draft.apiFormat === "anthropic-messages" || this.draft.apiFormat === "gemini-generative-language") {
      new Setting(this.contentEl).setName("thinkingBudget").addText((t) =>
        t
          .setPlaceholder("如 4096")
          .setValue(params.thinkingBudget !== undefined ? String(params.thinkingBudget) : "")
          .onChange((val) => {
            const trimmed = val.trim();
            const n = Number(trimmed);
            setParam("thinkingBudget", trimmed && Number.isFinite(n) ? n : undefined);
          }),
      );
    }
    new Setting(this.contentEl).setName("serviceTier").addDropdown((dd) => {
      dd.addOption("", "默认（不指定）");
      for (const tier of SERVICE_TIERS) dd.addOption(tier, tier);
      dd.setValue(params.serviceTier ?? "").onChange((val) => {
        setParam("serviceTier", val ? (val as ServiceTier) : undefined);
      });
    });
    new Setting(this.contentEl).setName("maxTokens").addText((t) =>
      t
        .setPlaceholder("留空使用服务端默认")
        .setValue(params.maxTokens !== undefined ? String(params.maxTokens) : "")
        .onChange((val) => {
          const trimmed = val.trim();
          const n = Number(trimmed);
          setParam("maxTokens", trimmed && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined);
        }),
    );

    this.probeStatusEl = this.contentEl.createDiv({ cls: "cr-inline-alert cr-probe-status" });
    this.probeStatusEl.hidden = true;

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    const testBtn = footer.createEl("button", { text: "测试连接", attr: { type: "button" } });
    testBtn.addEventListener("click", () => {
      void this.runProbe(testBtn);
    });

    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "保存",
      attr: { type: "button" },
    });
    saveBtn.addEventListener("click", () => {
      if (!this.providerId) {
        new Notice("请填写服务标识。");
        return;
      }
      void this.onSave(this.providerId, this.draft).then(() => this.close());
    });
  }

  private async runProbe(btn: HTMLButtonElement): Promise<void> {
    if (!this.probeStatusEl) return;
    btn.disabled = true;
    this.probeStatusEl.hidden = false;
    this.probeStatusEl.removeClass("is-error");
    this.probeStatusEl.setText("正在测试连接…");
    try {
      const result = await this.port.probeProvider(this.draft);
      this.probeStatusEl.setText(formatProbeSummary(result));
      this.probeStatusEl.classList.toggle("is-error", !result.chat && !result.embedding);
    } finally {
      btn.disabled = false;
    }
  }
}

// ============================================================================
// 任务参数三态覆盖弹窗（继承 / 覆盖 / 显式省略）
// ============================================================================

type OverrideMode = "inherit" | "override" | "omit";

class TaskOverrideModal extends Modal {
  private overrides: ModelParameterOverrides;

  constructor(
    app: App,
    private readonly taskType: TaskType,
    initial: ModelParameterOverrides | undefined,
    private readonly onSave: (next: ModelParameterOverrides) => Promise<void>,
  ) {
    super(app);
    this.overrides = { ...(initial ?? {}) };
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-override-modal");
    this.titleEl.setText(`${TASK_TYPE_LABELS[this.taskType] ?? this.taskType} · 参数覆盖`);
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      cls: "cr-muted-hint",
      text: "每项参数支持三种状态：继承（跟随服务默认）、覆盖（使用指定值）、显式省略（不向服务端发送该字段）。",
    });

    const fields: Array<{
      key: keyof ModelParameters;
      label: string;
      kind: "number" | "string" | "tier";
    }> = [
      { key: "temperature", label: "temperature", kind: "number" },
      { key: "topP", label: "topP", kind: "number" },
      { key: "reasoning_effort", label: "reasoning_effort", kind: "string" },
      { key: "thinkingLevel", label: "thinkingLevel", kind: "string" },
      { key: "thinkingBudget", label: "thinkingBudget", kind: "number" },
      { key: "serviceTier", label: "serviceTier", kind: "tier" },
      { key: "maxTokens", label: "maxTokens", kind: "number" },
      { key: "embeddingDimension", label: "embeddingDimension", kind: "number" },
    ];

    for (const f of fields) {
      this.renderTriStateField(f.key, f.label, f.kind);
    }

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan();
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "保存覆盖",
      attr: { type: "button" },
    });
    saveBtn.addEventListener("click", () => {
      void this.onSave(this.overrides).then(() => this.close());
    });
  }

  private renderTriStateField(
    key: keyof ModelParameters,
    label: string,
    kind: "number" | "string" | "tier",
  ): void {
    const raw = this.overrides[key];
    let mode: OverrideMode = raw === undefined ? "inherit" : raw === null ? "omit" : "override";
    let valueInput: HTMLInputElement | HTMLSelectElement | null = null;

    const setting = new Setting(this.contentEl).setName(label);
    setting.addDropdown((dd) =>
      dd
        .addOptions({ inherit: "继承", override: "覆盖", omit: "显式省略" })
        .setValue(mode)
        .onChange((val) => {
          mode = val as OverrideMode;
          if (mode === "inherit") delete this.overrides[key];
          else if (mode === "omit") this.overrides[key] = null;
          else if (valueInput) applyValue(valueInput.value);
          if (valueInput) valueInput.disabled = mode !== "override";
        }),
    );

    const applyValue = (str: string) => {
      const trimmed = str.trim();
      if (!trimmed) {
        delete this.overrides[key];
        return;
      }
      if (kind === "number") {
        const n = Number(trimmed);
        if (Number.isFinite(n)) (this.overrides as Record<string, unknown>)[key] = n;
      } else {
        (this.overrides as Record<string, unknown>)[key] = trimmed;
      }
    };

    if (kind === "tier") {
      setting.addDropdown((dd) => {
        for (const tier of SERVICE_TIERS) dd.addOption(tier, tier);
        dd.setValue(typeof raw === "string" ? raw : "standard");
        dd.setDisabled(mode !== "override");
        dd.onChange((val) => {
          if (mode === "override") applyValue(val);
        });
        valueInput = dd.selectEl;
      });
    } else {
      setting.addText((text) => {
        text.setValue(raw !== undefined && raw !== null ? String(raw) : "");
        text.setDisabled(mode !== "override");
        text.onChange((val) => {
          if (mode === "override") applyValue(val);
        });
        valueInput = text.inputEl;
      });
    }
  }
}

// ============================================================================
// 主设置标签页
// ============================================================================

export class CRSettingsTab extends PluginSettingTab {
  private vectorReportText = "";
  private singleNotePath = "";
  private advancedOpen = false;

  constructor(
    app: App,
    plugin: Plugin,
    private readonly port: SettingsPort,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("cr-settings");

    const settings = this.port.getSettings();

    this.renderProvidersSection(containerEl, settings);
    this.renderTaskRoutingSection(containerEl, settings);
    this.renderDirectoriesSection(containerEl, settings);
    this.renderIndexAndVerifySection(containerEl, settings);
    this.renderAdvancedSection(containerEl, settings);
    this.renderMaintenanceSection(containerEl);
  }

  private async patchAndRefresh(patch: Partial<PluginSettings>, redraw = false): Promise<void> {
    const result = await this.port.updateSettings(patch);
    if (!result.ok) new Notice(result.error.message);
    if (redraw) this.display();
  }

  // 1. 模型服务
  private renderProvidersSection(container: HTMLElement, settings: PluginSettings): void {
    new Setting(container).setName("模型服务").setHeading();

    const providerIds = Object.keys(settings.providers);
    new Setting(container)
      .setName("默认服务")
      .setDesc("任务路由未指定服务时使用的默认服务。")
      .addDropdown((dd) => {
        dd.addOption("", "（未选择）");
        for (const id of providerIds) dd.addOption(id, id);
        dd.setValue(settings.defaultProviderId).onChange((val) => {
          void this.patchAndRefresh({ defaultProviderId: val });
        });
      });

    if (providerIds.length === 0) {
      container.createDiv({ cls: "cr-muted-hint", text: "尚未配置任何模型服务，点击下方「添加服务」开始。" });
    } else {
      for (const id of providerIds) {
        const provider = settings.providers[id];
        const desc = `${API_FORMAT_LABELS[provider.apiFormat]} · ${provider.defaultChatModel || "未设聊天模型"}${provider.enabled ? "" : " · 已停用"}`;
        new Setting(container)
          .setName(id)
          .setDesc(desc)
          .addButton((btn) =>
            btn.setButtonText("测试连接").onClick(async () => {
              btn.setDisabled(true);
              try {
                const res = await this.port.probeProvider(provider);
                new Notice(`${id}：${formatProbeSummary(res)}`);
              } finally {
                btn.setDisabled(false);
              }
            }),
          )
          .addButton((btn) =>
            btn.setButtonText("编辑").onClick(() => {
              new ProviderEditorModal(this.app, this.port, id, provider, async (nextId, nextCfg) => {
                const current = this.port.getSettings();
                const nextProviders = { ...current.providers };
                if (nextId !== id) delete nextProviders[id];
                nextProviders[nextId] = nextCfg;
                const nextDefault = current.defaultProviderId === id ? nextId : current.defaultProviderId;
                const nextTaskModels = { ...current.taskModels };
                if (nextId !== id) {
                  for (const taskType of TASK_TYPES) {
                    if (nextTaskModels[taskType].providerId === id) {
                      nextTaskModels[taskType] = { ...nextTaskModels[taskType], providerId: nextId };
                    }
                  }
                }
                await this.patchAndRefresh(
                  { providers: nextProviders, defaultProviderId: nextDefault, taskModels: nextTaskModels },
                  true,
                );
              }).open();
            }),
          )
          .addButton((btn) =>
            btn
              .setWarning()
              .setButtonText("删除")
              .onClick(() => {
                const current = this.port.getSettings();
                const nextProviders = { ...current.providers };
                delete nextProviders[id];
                const nextDefault = current.defaultProviderId === id ? "" : current.defaultProviderId;
                const nextTaskModels = { ...current.taskModels };
                for (const taskType of TASK_TYPES) {
                  if (nextTaskModels[taskType].providerId === id) {
                    nextTaskModels[taskType] = { ...nextTaskModels[taskType], providerId: "" };
                  }
                }
                void this.patchAndRefresh(
                  { providers: nextProviders, defaultProviderId: nextDefault, taskModels: nextTaskModels },
                  true,
                );
              }),
          );
      }
    }

    new Setting(container).addButton((btn) =>
      btn
        .setCta()
        .setButtonText("添加服务")
        .onClick(() => {
          new ProviderEditorModal(this.app, this.port, null, undefined, async (id, cfg) => {
            const current = this.port.getSettings();
            const nextProviders = { ...current.providers, [id]: cfg };
            const nextDefault = current.defaultProviderId || id;
            await this.patchAndRefresh(
              { providers: nextProviders, defaultProviderId: nextDefault },
              true,
            );
          }).open();
        }),
    );
  }

  // 2. 任务模型路由（7 行）
  private renderTaskRoutingSection(container: HTMLElement, settings: PluginSettings): void {
    new Setting(container).setName("任务模型路由").setHeading();
    const providerIds = Object.keys(settings.providers);

    for (const taskType of TASK_TYPES) {
      const cfg = settings.taskModels[taskType] ?? { providerId: "", model: "" };
      new Setting(container)
        .setName(TASK_TYPE_LABELS[taskType] ?? taskType)
        .setDesc("服务与模型留空时继承全局默认配置。")
        .addDropdown((dd) => {
          dd.addOption("", "继承默认");
          for (const id of providerIds) dd.addOption(id, id);
          dd.setValue(cfg.providerId).onChange((val) => {
            const current = this.port.getSettings();
            void this.patchAndRefresh({
              taskModels: {
                ...current.taskModels,
                [taskType]: { ...current.taskModels[taskType], providerId: val },
              },
            });
          });
        })
        .addText((text) =>
          text
            .setPlaceholder("模型覆盖（可选）")
            .setValue(cfg.model)
            .onChange((val) => {
              const current = this.port.getSettings();
              void this.patchAndRefresh({
                taskModels: {
                  ...current.taskModels,
                  [taskType]: { ...current.taskModels[taskType], model: val.trim() },
                },
              });
            }),
        )
        .addButton((btn) =>
          btn.setButtonText("参数").onClick(() => {
            new TaskOverrideModal(this.app, taskType, cfg.parameters, async (nextParams) => {
              const current = this.port.getSettings();
              await this.patchAndRefresh({
                taskModels: {
                  ...current.taskModels,
                  [taskType]: { ...current.taskModels[taskType], parameters: nextParams },
                },
              });
            }).open();
          }),
        );
    }
  }

  // 3. 目录与记忆卡片
  private renderDirectoriesSection(container: HTMLElement, settings: PluginSettings): void {
    new Setting(container).setName("目录与记忆卡片").setHeading();

    for (const type of CR_TYPES) {
      new Setting(container)
        .setName(`${CR_TYPE_LABELS[type]}目录`)
        .addText((text) =>
          text.setValue(settings.directoryScheme[type]).onChange((val) => {
            const current = this.port.getSettings();
            void this.patchAndRefresh({
              directoryScheme: { ...current.directoryScheme, [type]: val.trim() },
            });
          }),
        );
    }

    new Setting(container)
      .setName("卡片源目录")
      .addText((text) =>
        text.setValue(settings.cardsSourceRoot).onChange((val) => {
          void this.patchAndRefresh({ cardsSourceRoot: val.trim() });
        }),
      );

    new Setting(container)
      .setName("卡片目标目录")
      .addText((text) =>
        text.setValue(settings.cardsTargetRoot).onChange((val) => {
          void this.patchAndRefresh({ cardsTargetRoot: val.trim() });
        }),
      );
  }

  // 4. 索引与重复检测
  private renderIndexAndVerifySection(container: HTMLElement, settings: PluginSettings): void {
    new Setting(container).setName("索引与重复检测").setHeading();

    new Setting(container)
      .setName("启用语义索引")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableSemanticIndexing).onChange((val) => {
          void this.patchAndRefresh({ enableSemanticIndexing: val });
        }),
      );

    new Setting(container)
      .setName("启用重复检测")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableDuplicateDetection).onChange((val) => {
          void this.patchAndRefresh({ enableDuplicateDetection: val });
        }),
      );

    new Setting(container)
      .setName("相似度阈值")
      .setDesc(`当前：${settings.similarityThreshold.toFixed(2)}`)
      .addSlider((slider) =>
        slider
          .setLimits(0.5, 0.99, 0.01)
          .setValue(settings.similarityThreshold)
          .setDynamicTooltip()
          .onChange((val) => {
            void this.patchAndRefresh({ similarityThreshold: Number(val.toFixed(2)) }, true);
          }),
      );

    new Setting(container)
      .setName("自动事实核查")
      .setDesc("开启后，写作完成会自动进入事实核查。")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableAutoVerify).onChange((val) => {
          void this.patchAndRefresh({ enableAutoVerify: val });
        }),
      );

    new Setting(container)
      .setName("核查报告展示方式")
      .addDropdown((dd) =>
        dd
          .addOptions({ expanded: "默认展开", collapsed: "默认折叠" })
          .setValue(settings.verifyReportPresentation)
          .onChange((val) => {
            void this.patchAndRefresh({
              verifyReportPresentation: val as PluginSettings["verifyReportPresentation"],
            });
          }),
      );
  }

  // 5. 执行与高级（可折叠）
  private renderAdvancedSection(container: HTMLElement, settings: PluginSettings): void {
    const details = container.createEl("details", { cls: "cr-settings-advanced" });
    details.open = this.advancedOpen;
    details.addEventListener("toggle", () => {
      this.advancedOpen = details.open;
    });
    details.createEl("summary", { text: "执行与高级" });

    new Setting(details)
      .setName("并发任务数")
      .addText((text) =>
        text.setValue(String(settings.concurrency)).onChange((val) => {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 1) void this.patchAndRefresh({ concurrency: Math.floor(n) });
        }),
      );

    new Setting(details)
      .setName("任务总超时（秒）")
      .addText((text) =>
        text.setValue(String(Math.round(settings.taskTimeoutMs / 1000))).onChange((val) => {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 10) void this.patchAndRefresh({ taskTimeoutMs: Math.round(n * 1000) });
        }),
      );

    new Setting(details)
      .setName("单次请求超时（秒）")
      .addText((text) =>
        text.setValue(String(Math.round(settings.providerTimeoutMs / 1000))).onChange((val) => {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 5) void this.patchAndRefresh({ providerTimeoutMs: Math.round(n * 1000) });
        }),
      );

    new Setting(details)
      .setName("最大尝试次数")
      .addText((text) =>
        text.setValue(String(settings.providerMaxAttempts)).onChange((val) => {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 1) void this.patchAndRefresh({ providerMaxAttempts: Math.floor(n) });
        }),
      );

    new Setting(details)
      .setName("流式保活")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableStreamingKeepalive).onChange((val) => {
          void this.patchAndRefresh({ enableStreamingKeepalive: val });
        }),
      );

    new Setting(details)
      .setName("传输通道")
      .addDropdown((dd) =>
        dd
          .addOptions({ "node-http": "Node HTTP", "renderer-fetch": "Renderer Fetch" })
          .setValue(settings.streamingTransport)
          .onChange((val) => {
            void this.patchAndRefresh({
              streamingTransport: val as PluginSettings["streamingTransport"],
            });
          }),
      );

    new Setting(details)
      .setName("日志级别")
      .addDropdown((dd) =>
        dd
          .addOptions({ debug: "debug", info: "info", warn: "warn", error: "error", silent: "silent" })
          .setValue(settings.logLevel)
          .onChange((val) => {
            void this.patchAndRefresh({ logLevel: val as LogLevel });
          }),
      );

    new Setting(details)
      .setName("默认队列筛选")
      .addDropdown((dd) =>
        dd
          .addOptions({ all: "全部", active: "进行中", failed: "失败" })
          .setValue(settings.queueDefaultFilter)
          .onChange((val) => {
            void this.patchAndRefresh({
              queueDefaultFilter: val as PluginSettings["queueDefaultFilter"],
            });
          }),
      );

    new Setting(details)
      .setName("队列每页条数")
      .addDropdown((dd) =>
        dd
          .addOptions({ "25": "25", "50": "50", "100": "100" })
          .setValue(String(settings.queuePageSize))
          .onChange((val) => {
            const n = Number(val);
            if (n === 25 || n === 50 || n === 100) void this.patchAndRefresh({ queuePageSize: n });
          }),
      );
  }

  // 6. 维护与备份
  private renderMaintenanceSection(container: HTMLElement): void {
    new Setting(container).setName("维护与备份").setHeading();

    const reportSetting = new Setting(container)
      .setName("向量索引维护")
      .setDesc(this.vectorReportText || "点击「扫描状态」查看当前索引健康情况。")
      .addButton((btn) =>
        btn.setButtonText("扫描状态").onClick(async () => {
          const res = await this.port.scanVectorMaintenance();
          if (!res.ok) {
            new Notice(res.error.message);
            return;
          }
          const r = res.value;
          this.vectorReportText = `已索引 ${r.indexedEntries} 条 · 缺失 ${r.missingNotes.length} 篇 · 陈旧 ${r.staleEntries} 条 · 待迁移旧文件 ${r.legacyFilesPendingMigration} 个`;
          this.display();
        }),
      )
      .addButton((btn) =>
        btn.setButtonText("补齐缺失向量").onClick(async () => {
          const res = await this.port.backfillVectors();
          if (!res.ok) new Notice(res.error.message);
          else new Notice(`已补齐 ${res.value.indexed} 篇，跳过 ${res.value.skipped} 篇，失败 ${res.value.failed} 篇。`);
        }),
      )
      .addButton((btn) =>
        btn.setButtonText("重建全部向量").onClick(async () => {
          const res = await this.port.rebuildVectors();
          if (!res.ok) new Notice(res.error.message);
          else new Notice(`已重建 ${res.value.indexed} 篇，跳过 ${res.value.skipped} 篇，失败 ${res.value.failed} 篇。`);
        }),
      )
      .addButton((btn) =>
        btn.setButtonText("清理旧版向量").onClick(async () => {
          const res = await this.port.cleanupLegacyVectors();
          if (!res.ok) new Notice(res.error.message);
          else new Notice(`已清理旧版向量文件 ${res.value.removed ?? 0} 个。`);
        }),
      );
    reportSetting.settingEl.addClass("cr-setting-maintenance-row");

    new Setting(container)
      .setName("重建指定笔记向量")
      .addText((text) =>
        text
          .setPlaceholder("C-知识库/笔记.md")
          .setValue(this.singleNotePath)
          .onChange((val) => {
            this.singleNotePath = val.trim();
          }),
      )
      .addButton((btn) =>
        btn.setButtonText("重建").onClick(async () => {
          if (!this.singleNotePath) return;
          const res = await this.port.reindexSingleNote(this.singleNotePath);
          if (!res.ok) new Notice(res.error.message);
          else new Notice(`已重建 ${res.value.indexed} 篇，失败 ${res.value.failed} 篇。`);
        }),
      );

    new Setting(container)
      .setName("导出公开设置")
      .setDesc("导出已脱敏 API Key 的设置 JSON。")
      .addButton((btn) =>
        btn.setButtonText("导出").onClick(() => {
          const payload = this.port.exportPublicSettings();
          new ExportJsonModal(this.app, JSON.stringify(payload, null, 2)).open();
        }),
      );

    new Setting(container)
      .setName("备份并重置运行数据")
      .setDesc("仅备份插件设置与 data/ 目录（排除 backups/），不含笔记与卡片正文。")
      .addButton((btn) =>
        btn
          .setWarning()
          .setButtonText("备份并重置")
          .onClick(() => {
            new SettingsConfirmModal(
              this.app,
              "确认备份并重置运行数据",
              "此操作会备份插件设置与 data/（不含知识库 Markdown 正文与卡片），随后重置设置与运行态。是否继续？",
              "确认备份并重置",
              async () => {
                const res = await this.port.backupAndReset();
                if (!res.ok) new Notice(res.error.message);
                else {
                  new Notice(`已备份至 ${res.value.backupPath} 并完成重置。`);
                  this.display();
                }
              },
            ).open();
          }),
      );
  }
}
