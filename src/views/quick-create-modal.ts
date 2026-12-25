/**
 * 快速创建概念弹窗（基于 Obsidian 原生 SuggestModal）。
 * 流程：输入概念 -> 回车识别 -> 上下键或点击选择类型 -> 立即创建种子笔记。
 */

import { type App, Notice, SuggestModal } from "obsidian";
import { CR_TYPE_LABELS } from "../shared/stages";
import { CR_TYPES, type CRType, type DefinePreview } from "../shared/types";
import { formatConceptName } from "../shared/utils";
import type { WorkbenchPort } from "./port";

export interface QuickCreateOption {
  kind: "define" | "candidate" | "message";
  query?: string;
  type?: CRType;
  confidence?: number;
  displayName?: string;
  chinese?: string;
  english?: string;
  coreDefinition?: string;
  label: string;
}

export class QuickCreateModal extends SuggestModal<QuickCreateOption> {
  private abortController: AbortController | null = null;
  private elapsedTimer: number | null = null;
  private startedAt = 0;
  private definingQuery = "";
  private preview: DefinePreview | null = null;
  private statusMessage = "";
  private busy = false;
  private statusEl: HTMLElement | null = null;
  private lastQuery = "";

  constructor(
    app: App,
    private readonly port: WorkbenchPort,
  ) {
    super(app);
    this.emptyStateText = "输入概念名称或描述，按 Enter 开始识别";
    this.setPlaceholder("输入概念名称或描述，回车识别…");
    this.setInstructions([
      { command: "↵", purpose: "识别概念或创建选中类型" },
      { command: "↑↓", purpose: "选择候选项" },
      { command: "esc", purpose: "取消并关闭" },
    ]);
    this.modalEl.addClass("cr-quick-create-modal");
  }

  onOpen(): void {
    super.onOpen?.();
    this.statusEl = this.contentEl.createDiv({ cls: "cr-quick-create__status" });
    this.inputEl.addEventListener("input", this.onQueryInput);
    this.inputEl.addEventListener("keydown", this.onInputKeyDown);
    this.updateStatus();
  }

  onClose(): void {
    this.cancelDefine();
    this.inputEl.removeEventListener("input", this.onQueryInput);
    this.inputEl.removeEventListener("keydown", this.onInputKeyDown);
    super.onClose?.();
  }

  private readonly onQueryInput = (): void => {
    const query = this.inputEl.value.trim();
    if (query === this.lastQuery) return;
    this.lastQuery = query;
    // 修改输入时清空上一轮候选，避免误选旧概念。
    if (this.preview && query !== this.definingQuery) {
      this.preview = null;
      this.statusMessage = "";
      this.renderOptions(query);
    }
    this.updateStatus();
  };

  private readonly onInputKeyDown = (evt: KeyboardEvent): void => {
    if (evt.key !== "Enter" || evt.isComposing) return;
    const query = this.inputEl.value.trim();
    if (!query || this.preview || this.busy) return;
    evt.preventDefault();
    evt.stopPropagation();
    void this.runDefine(query);
  };

  getSuggestions(query: string): QuickCreateOption[] {
    const trimmed = query.trim();
    if (this.preview) {
      return this.buildCandidateOptions(this.preview);
    }
    if (this.busy) {
      return [
        {
          kind: "message",
          label: `正在识别「${this.definingQuery}」…`,
        },
      ];
    }
    if (!trimmed) {
      const avail = this.port.getTaskAvailability("define");
      if (!avail.available) {
        return [
          {
            kind: "message",
            label: avail.reason ?? "概念识别模型尚未配置，请先在设置中配置。",
          },
        ];
      }
      return [];
    }
    return [
      {
        kind: "define",
        query: trimmed,
        label: `识别概念：${trimmed}`,
      },
    ];
  }

  renderSuggestion(item: QuickCreateOption, el: HTMLElement): void {
    el.addClass("cr-quick-create__item");
    if (item.kind === "define") {
      el.createSpan({ cls: "cr-quick-create__item-title", text: item.label });
      el.createSpan({ cls: "cr-quick-create__item-hint", text: "回车开始识别五类候选" });
      return;
    }
    if (item.kind === "message") {
      el.addClass("is-muted");
      el.createSpan({ cls: "cr-quick-create__item-title", text: item.label });
      return;
    }
    const header = el.createDiv({ cls: "cr-quick-create__candidate-head" });
    header.createSpan({
      cls: "cr-badge cr-badge--type",
      text: item.type ? CR_TYPE_LABELS[item.type] : "",
    });
    header.createSpan({
      cls: "cr-quick-create__item-title",
      text: item.displayName ?? item.label,
    });
    if (typeof item.confidence === "number") {
      header.createSpan({
        cls: "cr-badge cr-badge--confidence",
        text: `${Math.round(item.confidence * 100)}%`,
      });
    }
    if (item.coreDefinition) {
      el.createDiv({ cls: "cr-quick-create__item-desc", text: item.coreDefinition });
    }
  }

  onChooseSuggestion(item: QuickCreateOption, _evt: MouseEvent | KeyboardEvent): void {
    if (item.kind === "define" && item.query) {
      void this.runDefine(item.query);
      return;
    }
    if (item.kind === "candidate" && item.type && this.preview) {
      void this.confirmCandidate(item);
    }
  }

  /** 启动概念识别并定时刷新等待秒数。 */
  async runDefine(rawQuery: string): Promise<void> {
    const query = rawQuery.trim();
    if (!query) return;

    const avail = this.port.getTaskAvailability("define");
    if (!avail.available) {
      this.statusMessage = avail.reason ?? "概念识别模型尚未配置。";
      this.updateStatus(true);
      return;
    }

    this.cancelDefine();
    const controller = new AbortController();
    this.busy = true;
    this.definingQuery = query;
    this.preview = null;
    this.statusMessage = "";
    this.startedAt = Date.now();
    this.abortController = controller;
    this.startTimer();
    this.updateStatus();
    this.renderOptions(query);

    const result = await this.port.defineConcept(query, controller.signal);
    if (controller.signal.aborted || this.abortController !== controller) return;

    this.stopTimer();
    this.busy = false;
    this.abortController = null;

    if (!result.ok) {
      this.statusMessage = result.error.message;
      this.updateStatus(true);
      this.renderOptions(query);
      return;
    }

    this.preview = result.value;
    this.statusMessage = "已生成五类候选，选择一项回车即可创建。";
    this.updateStatus();
    this.renderOptions(query);
  }

  private async confirmCandidate(item: QuickCreateOption): Promise<void> {
    if (!item.type || !this.preview) return;
    this.busy = true;
    this.statusMessage = `正在创建「${item.displayName ?? item.label}」…`;
    this.updateStatus();

    const result = await this.port.confirmCreate({
      type: item.type,
      name: {
        chinese: item.chinese ?? "",
        english: item.english ?? "",
      },
      coreDefinition: this.preview.coreDefinition,
      source: "define",
      parents: [],
    });

    this.busy = false;
    if (!result.ok) {
      this.statusMessage = result.error.message;
      this.updateStatus(true);
      return;
    }

    new Notice(`已创建「${result.value.title}」，开始写入队列。`);
    this.close();
  }

  private buildCandidateOptions(preview: DefinePreview): QuickCreateOption[] {
    return [...CR_TYPES]
      .map((type) => {
        const candidate = preview.candidates[type];
        const displayName = formatConceptName(candidate.name) || this.definingQuery;
        return {
          kind: "candidate" as const,
          type,
          confidence: candidate.confidence,
          displayName,
          chinese: candidate.name.chinese,
          english: candidate.name.english,
          coreDefinition: preview.coreDefinition,
          label: `${CR_TYPE_LABELS[type]} · ${displayName}`,
        };
      })
      .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
  }

  private renderOptions(query: string): void {
    // 真实 Obsidian 宿主上优先触发原生 SuggestModal 的 chooser 刷新，确保 ↑↓ 与 Enter 键选择候选生效。
    const hostUpdate = (this as unknown as { updateSuggestions?: () => void }).updateSuggestions;
    if (typeof hostUpdate === "function") {
      hostUpdate.call(this);
      return;
    }
    const options = this.getSuggestions(query);
    this.resultContainerEl.empty();
    for (const option of options) {
      const row = this.resultContainerEl.createDiv({ cls: "suggestion-item" });
      this.renderSuggestion(option, row);
      if (option.kind !== "message") {
        row.addEventListener("click", (evt) => {
          this.onChooseSuggestion(option, evt);
        });
      }
    }
  }

  private startTimer(): void {
    this.stopTimer();
    this.elapsedTimer = window.setInterval(() => {
      this.updateStatus();
    }, 1000);
  }

  private stopTimer(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private cancelDefine(): void {
    this.stopTimer();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.busy = false;
  }

  private updateStatus(isError = false): void {
    if (!this.statusEl) return;
    this.statusEl.empty();
    this.statusEl.classList.toggle("is-error", isError);

    if (this.busy && this.definingQuery && !this.preview) {
      const sec = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
      this.statusEl.createSpan({ text: `正在识别 · 已用 ${sec}s` });
      const cancelBtn = this.statusEl.createEl("button", {
        cls: "cr-btn-link",
        text: "取消",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.cancelDefine();
        this.inputEl.value = "";
        this.lastQuery = "";
        this.statusMessage = "";
        this.renderOptions("");
        this.updateStatus();
      });
      return;
    }
    if (this.statusMessage) {
      this.statusEl.setText(this.statusMessage);
    }
  }
}
