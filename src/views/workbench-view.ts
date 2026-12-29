/**
 * Cognitive Razor 原生工作台视图（ItemView）。
 * 专为 280–420px 右侧边栏设计的四段式简洁布局：
 * 1. 新建概念
 * 2. 当前笔记（动作网格 + 互斥拓展/修订面板 + 核查问题）
 * 3. 任务队列（筛选、暂停/恢复、重试、可折叠错误详情）
 * 4. 相似笔记与恢复记录（为空时单行静默）
 */

import { ItemView, Modal, Notice, type TFile, type WorkspaceLeaf, setIcon } from "obsidian";
import { CR_TYPE_LABELS, STAGE_LABELS } from "../shared/stages";
import {
  CR_TYPES,
  type CRType,
  type DefinePreview,
  type DuplicateMergeOperation,
  type ExpandCandidate,
  type NoteState,
  type QueueSnapshot,
  type Result,
  type TaskRecord,
  type VerifyIssue,
} from "../shared/types";
import { classifyDuplicatePair, err, extractLinkTarget, formatConceptName, type DuplicateCategory } from "../shared/utils";
import { MergeModal } from "./merge-modal";
import { PatchReviewModal } from "./patch-review-modal";
import type { ActiveNoteInfo, DuplicatePairView, VerifyFixResult, WorkbenchPort } from "./port";

export const VIEW_TYPE_CR_WORKBENCH = "cr-workbench";

const NOTE_STATE_LABELS: Record<NoteState, string> = {
  seed: "种子",
  draft: "草稿",
  evergreen: "常青",
};

const TASK_STATE_LABELS: Record<TaskRecord["state"], string> = {
  pending: "排队中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

const RECOVERY_PHASE_LABELS: Record<DuplicateMergeOperation["phase"], string> = {
  prepared: "尚未写入",
  "canonical-written": "已写入主笔记",
  "links-repaired": "已修复链接",
  "redundant-trash-pending": "待移入回收站",
  "redundant-trashed": "冗余笔记已移入回收站",
  completed: "已完成",
  failed: "已失败",
};

type QueueFilter = "all" | "running" | "pending" | "failed";
type InlinePanelMode = "none" | "expand" | "revise";

class ActionConfirmModal extends Modal {
  constructor(
    app: ItemView["app"],
    private readonly titleText: string,
    private readonly message: string,
    private readonly confirmText: string,
    private readonly onConfirm: () => void,
    private readonly danger = true,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-confirm-modal");
    this.titleEl.setText(this.titleText);
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: this.message });

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan();
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const confirmBtn = actions.createEl("button", {
      cls: this.danger ? "mod-warning" : "mod-cta",
      text: this.confirmText,
      attr: { type: "button" },
    });
    confirmBtn.addEventListener("click", () => {
      this.close();
      this.onConfirm();
    });
  }
}

export class WorkbenchView extends ItemView {
  private readonly unsubs: Array<() => void> = [];

  // ---- 新建概念状态 ----
  private defineInput = "";
  private defineAbort: AbortController | null = null;
  private defineBusy = false;
  private defineStartedAt = 0;
  private defineTimer: number | null = null;
  private definePreview: DefinePreview | null = null;
  private defineSelectedType: CRType | null = null;
  private defineNameZh = "";
  private defineNameEn = "";
  private defineFeedback = "";
  private defineFeedbackError = false;
  private defineTimerEl: HTMLElement | null = null;

  // ---- 当前笔记状态 ----
  private activeFile: TFile | null = null;
  private activeNoteInfo: ActiveNoteInfo | null = null;
  private activeNoteLoadSeq = 0;
  private inlinePanel: InlinePanelMode = "none";
  private expandCandidates: ExpandCandidate[] = [];
  private expandChecked = new Set<number>();
  private expandLoading = false;
  private expandLoadSeq = 0;
  private expandError = "";
  /** 按文件路径保留未提交的局部修订草稿，切换笔记或收起面板不丢失。 */
  private readonly reviseDrafts = new Map<string, string>();
  private readonly reviseBusyPaths = new Set<string>();
  private noteFeedback = "";
  private noteFeedbackError = false;
  private verifyIssues: VerifyIssue[] = [];
  private readonly verifyFixBusyPaths = new Set<string>();
  private selectedVerifyIndex: number | null = null;

  // ---- 队列状态 ----
  private queueSnapshot: QueueSnapshot = { paused: false, tasks: [] };
  private queueFilter: QueueFilter = "all";
  private queueExpanded = true;

  // ---- 相似笔记分组与筛选状态 ----
  private dupExpanded = true;
  private dupTab: "likely" | "cross" | "sibling" | "all" = "likely";
  private dupTabUserChosen = false;
  private dupTypeFilter: CRType | "all" = "all";

  // ---- DOM 分区容器（局部重绘，保持输入焦点与滚动位置） ----
  private createSectionEl: HTMLElement | null = null;
  private noteSectionEl: HTMLElement | null = null;
  private queueSectionEl: HTMLElement | null = null;
  private dupSectionEl: HTMLElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly port: WorkbenchPort,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_CR_WORKBENCH;
  }

  getDisplayText(): string {
    return "Cognitive Razor";
  }

  getIcon(): string {
    return "sparkles";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("cr-workbench");

    this.createSectionEl = this.contentEl.createEl("section", {
      cls: "cr-wb-section cr-wb-create",
      attr: { "data-section": "create" },
    });
    this.noteSectionEl = this.contentEl.createEl("section", {
      cls: "cr-wb-section cr-wb-note",
      attr: { "data-section": "note" },
    });
    this.queueSectionEl = this.contentEl.createEl("section", {
      cls: "cr-wb-section cr-wb-queue",
      attr: { "data-section": "queue" },
    });
    this.dupSectionEl = this.contentEl.createEl("section", {
      cls: "cr-wb-section cr-wb-duplicates",
      attr: { "data-section": "duplicates" },
    });

    this.queueSnapshot = this.port.getQueueSnapshot();
    this.unsubs.push(
      this.port.subscribeQueue((snapshot) => {
        this.queueSnapshot = snapshot;
        this.renderQueueSection();
        this.renderDuplicatesSection();
      }),
    );
    this.unsubs.push(
      this.port.subscribeDuplicates(() => {
        this.renderDuplicatesSection();
      }),
    );
    if (this.port.subscribeNotesChange) {
      this.unsubs.push(
        this.port.subscribeNotesChange(() => {
          if (this.activeFile) void this.loadActiveNote(this.activeFile);
        }),
      );
    }
    if (this.port.subscribeSettings) {
      this.unsubs.push(
        this.port.subscribeSettings(() => {
          this.renderCreateSection();
          this.renderNoteSection();
        }),
      );
    }
    if (this.port.subscribeActiveFile) {
      this.unsubs.push(
        this.port.subscribeActiveFile((file) => {
          void this.setActiveFile(file);
        }),
      );
    }

    this.contentEl.addEventListener("keydown", this.onGlobalKeyDown);

    this.renderCreateSection();
    this.renderQueueSection();
    this.renderDuplicatesSection();

    const initialFile = this.port.getActiveFile?.() ?? null;
    await this.setActiveFile(initialFile);
  }

  async onClose(): Promise<void> {
    this.activeFile = null;
    this.activeNoteLoadSeq++;
    this.stopDefineTimer();
    if (this.defineAbort) {
      this.defineAbort.abort();
      this.defineAbort = null;
    }
    this.contentEl.removeEventListener("keydown", this.onGlobalKeyDown);
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
  }

  /** 外部或测试切换当前笔记时调用。 */
  async setActiveFile(file: TFile | null): Promise<void> {
    const prevPath = this.activeFile?.path ?? null;
    const nextPath = file?.path ?? null;
    // 从编辑区切到工作台侧栏点击按钮时，Obsidian 会在 mousedown 阶段触发 active-leaf-change
    // 但当前笔记并未变化；若此时重绘整个当前笔记区（el.empty()），会销毁按钮并吞掉第一次点击。
    if (prevPath === nextPath && (nextPath === null ? this.activeNoteInfo === null : this.activeNoteInfo?.path === nextPath)) {
      return;
    }
    this.activeFile = file;
    if (prevPath !== nextPath) {
      this.activeNoteInfo = null;
      this.verifyIssues = [];
      this.inlinePanel = "none";
      this.selectedVerifyIndex = null;
      this.expandCandidates = [];
      this.expandChecked.clear();
      this.expandError = "";
      this.noteFeedback = "";
      this.noteFeedbackError = false;
      this.renderNoteSection();
    }
    if (file) await this.loadActiveNote(file);
  }

  private async loadActiveNote(file: TFile): Promise<void> {
    if (this.activeFile?.path !== file.path) return;
    const seq = ++this.activeNoteLoadSeq;
    const info = await this.port.getNoteInfo(file);
    if (seq !== this.activeNoteLoadSeq || this.activeFile?.path !== file.path) return;
    const issues = info.isKnowledgeNote ? await this.port.getVerifyIssues(file) : [];
    if (seq !== this.activeNoteLoadSeq || this.activeFile?.path !== file.path) return;
    this.activeNoteInfo = info;
    this.verifyIssues = issues;
    this.renderNoteSection();
  }

  private readonly onGlobalKeyDown = (evt: KeyboardEvent): void => {
    if (evt.key !== "Escape") return;
    // 若有 Obsidian 弹窗打开，Esc 只交给弹窗处理，不收起工作台内联面板。
    if (document.body.querySelector(".modal-container")) return;
    if (this.inlinePanel !== "none") {
      evt.preventDefault();
      this.inlinePanel = "none";
      this.renderNoteSection();
    }
  };

  // ==========================================================================
  // Section 1: 新建概念
  // ==========================================================================

  private renderCreateSection(): void {
    const el = this.createSectionEl;
    if (!el) return;
    el.empty();
    this.defineTimerEl = null;

    const header = el.createDiv({ cls: "cr-wb-section__header" });
    header.createEl("h3", { text: "新建概念" });
    if (this.port.openSettings) {
      const gearBtn = header.createEl("button", {
        cls: "clickable-icon cr-icon-btn",
        attr: { type: "button", "aria-label": "打开设置", title: "打开设置" },
      });
      setIcon(gearBtn, "settings");
      gearBtn.addEventListener("click", () => this.port.openSettings?.());
    }

    const defineAvail = this.port.getTaskAvailability("define");

    const row = el.createDiv({ cls: "cr-wb-input-row" });
    const input = row.createEl("input", {
      cls: "cr-wb-input",
      attr: {
        type: "text",
        placeholder: "输入概念名称或描述…",
        "aria-label": "输入概念",
      },
    });
    input.value = this.defineInput;
    input.disabled = this.defineBusy;
    input.addEventListener("input", () => {
      this.defineInput = input.value;
    });
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.isComposing) {
        evt.preventDefault();
        void this.startDefine();
      }
    });

    const defineBtn = row.createEl("button", {
      cls: "mod-cta cr-wb-primary-btn",
      text: "识别概念",
      attr: { type: "button" },
    });
    defineBtn.disabled = this.defineBusy || !defineAvail.available;
    if (!defineAvail.available && defineAvail.reason) {
      defineBtn.title = defineAvail.reason;
    }
    defineBtn.addEventListener("click", () => {
      void this.startDefine();
    });

    if (!defineAvail.available) {
      const hint = el.createDiv({ cls: "cr-inline-alert is-warning" });
      hint.createSpan({ text: defineAvail.reason ?? "概念识别模型尚未配置。" });
      if (this.port.openSettings) {
        const link = hint.createEl("button", {
          cls: "cr-btn-link",
          text: "去设置",
          attr: { type: "button" },
        });
        link.addEventListener("click", () => this.port.openSettings?.());
      }
    }

    if (this.defineBusy) {
      const status = el.createDiv({ cls: "cr-wb-defining" });
      const sec = Math.max(0, Math.floor((Date.now() - this.defineStartedAt) / 1000));
      this.defineTimerEl = status.createSpan({ text: `正在识别 · 已用 ${sec}s` });
      const cancelBtn = status.createEl("button", {
        cls: "cr-btn-link is-danger",
        text: "取消",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => this.cancelDefineAndClear());
    }

    if (this.defineFeedback) {
      el.createDiv({
        cls: `cr-inline-alert${this.defineFeedbackError ? " is-error" : ""}`,
        text: this.defineFeedback,
      });
    }

    if (this.definePreview) {
      this.renderDefinePicker(el, this.definePreview);
    }
  }

  private renderDefinePicker(parent: HTMLElement, preview: DefinePreview): void {
    const picker = parent.createDiv({ cls: "cr-define-picker" });
    picker.createDiv({ cls: "cr-define-picker__title", text: "请选择概念类型" });

    const grid = picker.createDiv({ cls: "cr-define-picker__grid" });
    for (const type of CR_TYPES) {
      const candidate = preview.candidates[type];
      const selected = this.defineSelectedType === type;
      const chip = grid.createEl("button", {
        cls: `cr-type-chip${selected ? " is-selected" : ""}`,
        attr: { type: "button", "data-type": type },
      });
      chip.createSpan({ cls: "cr-type-chip__label", text: CR_TYPE_LABELS[type] });
      chip.createSpan({
        cls: "cr-type-chip__conf",
        text: `${Math.round(candidate.confidence * 100)}%`,
      });
      chip.addEventListener("click", () => {
        this.defineSelectedType = type;
        this.defineNameZh = candidate.name.chinese;
        this.defineNameEn = candidate.name.english;
        this.renderCreateSection();
      });
    }

    if (this.defineSelectedType) {
      const nameRow = picker.createDiv({ cls: "cr-define-picker__names" });
      const zhInput = nameRow.createEl("input", {
        cls: "cr-wb-input",
        attr: { type: "text", placeholder: "中文名", "aria-label": "中文名" },
      });
      zhInput.value = this.defineNameZh;
      zhInput.addEventListener("input", () => {
        this.defineNameZh = zhInput.value;
      });

      const enInput = nameRow.createEl("input", {
        cls: "cr-wb-input",
        attr: { type: "text", placeholder: "英文名", "aria-label": "英文名" },
      });
      enInput.value = this.defineNameEn;
      enInput.addEventListener("input", () => {
        this.defineNameEn = enInput.value;
      });

      const actions = picker.createDiv({ cls: "cr-define-picker__actions" });
      const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
      cancelBtn.addEventListener("click", () => {
        this.definePreview = null;
        this.defineSelectedType = null;
        this.renderCreateSection();
      });
      const createBtn = actions.createEl("button", {
        cls: "mod-cta",
        text: "确认创建",
        attr: { type: "button" },
      });
      createBtn.addEventListener("click", () => {
        void this.confirmDefineCreate();
      });
    }
  }

  private async startDefine(): Promise<void> {
    const query = this.defineInput.trim();
    if (!query || this.defineBusy) return;
    if (!this.port.getTaskAvailability("define").available) return;

    this.defineAbort?.abort();
    const controller = new AbortController();
    this.defineAbort = controller;
    this.defineBusy = true;
    this.defineStartedAt = Date.now();
    this.definePreview = null;
    this.defineSelectedType = null;
    this.defineFeedback = "";
    this.defineFeedbackError = false;
    this.startDefineTimer();
    this.renderCreateSection();

    const result = await this.port.defineConcept(query, controller.signal);
    if (controller.signal.aborted || this.defineAbort !== controller) return;

    this.stopDefineTimer();
    this.defineBusy = false;
    this.defineAbort = null;

    if (!result.ok) {
      this.defineFeedback = result.error.message;
      this.defineFeedbackError = true;
      this.renderCreateSection();
      return;
    }

    this.definePreview = result.value;
    // 默认预选置信度最高的类型，减少一次点击。
    const best = [...CR_TYPES].sort(
      (a, b) => result.value.candidates[b].confidence - result.value.candidates[a].confidence,
    )[0];
    this.defineSelectedType = best;
    this.defineNameZh = result.value.candidates[best].name.chinese;
    this.defineNameEn = result.value.candidates[best].name.english;
    this.renderCreateSection();
  }

  private cancelDefineAndClear(): void {
    this.stopDefineTimer();
    if (this.defineAbort) {
      this.defineAbort.abort();
      this.defineAbort = null;
    }
    this.defineBusy = false;
    this.defineInput = "";
    this.definePreview = null;
    this.defineSelectedType = null;
    this.defineFeedback = "";
    this.defineFeedbackError = false;
    this.renderCreateSection();
  }

  private async confirmDefineCreate(): Promise<void> {
    if (!this.definePreview || !this.defineSelectedType) return;
    const result = await this.port.confirmCreate({
      type: this.defineSelectedType,
      name: { chinese: this.defineNameZh.trim(), english: this.defineNameEn.trim() },
      coreDefinition: this.definePreview.coreDefinition,
      source: "define",
      parents: [],
    });
    if (!result.ok) {
      this.defineFeedback = result.error.message;
      this.defineFeedbackError = true;
      this.renderCreateSection();
      return;
    }
    new Notice(`已创建「${result.value.title}」`);
    this.defineInput = "";
    this.definePreview = null;
    this.defineSelectedType = null;
    this.defineFeedback = "";
    this.renderCreateSection();
  }

  private startDefineTimer(): void {
    this.stopDefineTimer();
    this.defineTimer = window.setInterval(() => {
      if (this.defineTimerEl && this.defineBusy) {
        const sec = Math.max(0, Math.floor((Date.now() - this.defineStartedAt) / 1000));
        this.defineTimerEl.setText(`正在识别 · 已用 ${sec}s`);
      }
    }, 1000);
  }

  private stopDefineTimer(): void {
    if (this.defineTimer !== null) {
      window.clearInterval(this.defineTimer);
      this.defineTimer = null;
    }
  }

  // ==========================================================================
  // Section 2: 当前笔记
  // ==========================================================================

  private renderNoteSection(): void {
    const el = this.noteSectionEl;
    if (!el) return;
    el.empty();

    const header = el.createDiv({ cls: "cr-wb-section__header" });
    header.createEl("h3", { text: "当前笔记" });

    const info = this.activeNoteInfo;
    if (!info || !this.activeFile) {
      el.createDiv({ cls: "cr-wb-calm-line", text: "打开一篇知识笔记以查看操作。" });
      return;
    }

    if (!info.isKnowledgeNote) {
      el.createDiv({ cls: "cr-wb-calm-line", text: "当前笔记不是知识节点。" });
      return;
    }

    const headCard = el.createDiv({ cls: "cr-note-head" });
    headCard.createDiv({ cls: "cr-note-head__title", text: info.title ?? info.file.basename });
    const badges = headCard.createDiv({ cls: "cr-note-head__badges" });
    if (info.type) {
      badges.createSpan({ cls: "cr-badge cr-badge--type", text: CR_TYPE_LABELS[info.type] });
    }
    if (info.status) {
      badges.createSpan({
        cls: `cr-badge cr-badge--state is-${info.status}`,
        text: NOTE_STATE_LABELS[info.status],
      });
    }

    const grid = el.createDiv({ cls: "cr-action-grid" });
    const writeAvail = this.port.getTaskAvailability("write");
    const verifyAvail = this.port.getTaskAvailability("verify");
    const cardsAvail = this.port.getTaskAvailability("cards");

    const addAction = (
      label: string,
      active: boolean,
      disabled: boolean,
      tooltip: string | undefined,
      onClick: () => void,
    ) => {
      const btn = grid.createEl("button", {
        cls: `cr-action-btn${active ? " is-active" : ""}`,
        text: label,
        attr: { type: "button" },
      });
      btn.disabled = disabled;
      if (tooltip) btn.title = tooltip;
      btn.addEventListener("click", onClick);
    };

    addAction(
      "拓展笔记",
      this.inlinePanel === "expand",
      !writeAvail.available,
      writeAvail.available ? "拓展下位或抽象概念" : writeAvail.reason,
      () => {
        if (this.inlinePanel === "expand") {
          this.inlinePanel = "none";
          this.renderNoteSection();
        } else {
          this.inlinePanel = "expand";
          void this.loadExpandCandidates(info.file);
        }
      },
    );

    addAction(
      "局部修订",
      this.inlinePanel === "revise",
      !writeAvail.available,
      writeAvail.available ? "按要求或资料摘录修订正文" : writeAvail.reason,
      () => {
        this.inlinePanel = this.inlinePanel === "revise" ? "none" : "revise";
        this.renderNoteSection();
      },
    );

    addAction(
      "事实核查",
      false,
      !verifyAvail.available,
      verifyAvail.available ? "核查正文事实与论证" : verifyAvail.reason,
      () => {
        void this.triggerVerify(info.file);
      },
    );

    addAction(
      "生成记忆卡片",
      false,
      !cardsAvail.available,
      cardsAvail.available ? "生成记忆卡片并追加到习题库" : cardsAvail.reason,
      () => {
        void this.triggerCards(info.file);
      },
    );

    if (this.noteFeedback) {
      el.createDiv({
        cls: `cr-inline-alert${this.noteFeedbackError ? " is-error" : ""}`,
        text: this.noteFeedback,
      });
    }

    // 互斥的共享内联面板槽（Expand 或 Revise）
    if (this.inlinePanel === "expand") {
      this.renderExpandPanel(el, info.file);
    } else if (this.inlinePanel === "revise") {
      this.renderRevisePanel(el, info.file);
    }

    // 核查报告顶层问题清单
    if (this.verifyIssues.length > 0) {
      this.renderVerifyIssues(el, info.file);
    }
  }

  private showNoteFeedback(file: TFile, message: string, isError: boolean): void {
    if (this.activeFile?.path !== file.path) {
      new Notice(`「${file.basename}」${message}`);
      return;
    }
    this.noteFeedback = message;
    this.noteFeedbackError = isError;
    this.renderNoteSection();
  }

  private async loadExpandCandidates(file: TFile): Promise<void> {
    const seq = ++this.expandLoadSeq;
    this.expandLoading = true;
    this.expandError = "";
    this.expandCandidates = [];
    this.expandChecked.clear();
    this.renderNoteSection();

    const result = await this.port.getExpandCandidates(file);
    if (seq !== this.expandLoadSeq || this.activeFile?.path !== file.path || this.inlinePanel !== "expand") return;
    this.expandLoading = false;
    if (!result.ok) {
      this.expandError = result.error.message;
    } else {
      this.expandCandidates = result.value;
    }
    this.renderNoteSection();
  }

  private renderExpandPanel(parent: HTMLElement, file: TFile): void {
    const panel = parent.createDiv({ cls: "cr-inline-panel cr-expand-panel" });
    const actionableIndices: number[] = [];
    this.expandCandidates.forEach((candidate, idx) => {
      if (!candidate.exists || candidate.update) actionableIndices.push(idx);
    });

    const head = panel.createDiv({ cls: "cr-inline-panel__head" });
    const titleWrap = head.createDiv({ cls: "cr-inline-panel__title" });
    titleWrap.createSpan({ text: "拓展候选" });
    if (!this.expandLoading && !this.expandError && this.expandCandidates.length > 0) {
      titleWrap.createSpan({
        cls: "cr-muted-hint",
        text: `（可选 ${actionableIndices.length}/${this.expandCandidates.length}）`,
      });
    }
    const closeBtn = head.createEl("button", {
      cls: "cr-btn-link",
      text: "收起",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => {
      this.inlinePanel = "none";
      this.renderNoteSection();
    });

    if (this.expandLoading) {
      panel.createDiv({ cls: "cr-muted-hint", text: "正在分析可拓展概念…" });
      return;
    }
    if (this.expandError) {
      panel.createDiv({ cls: "cr-inline-alert is-error", text: this.expandError });
      return;
    }
    if (this.expandCandidates.length === 0) {
      panel.createDiv({ cls: "cr-muted-hint", text: "未发现可拓展的新概念。" });
      return;
    }

    // 批量选择工具栏：全选 / 取消全选，以及多类型时的按类型快选。
    if (actionableIndices.length > 0) {
      const toolbar = panel.createDiv({ cls: "cr-expand-toolbar" });
      const allSelected = actionableIndices.every((idx) => this.expandChecked.has(idx));
      const selectAllBtn = toolbar.createEl("button", {
        cls: "cr-btn-link",
        text: allSelected ? "取消全选" : "全选",
        attr: { type: "button", "data-expand-select": "all" },
      });
      selectAllBtn.addEventListener("click", () => {
        if (allSelected) {
          this.expandChecked.clear();
        } else {
          for (const idx of actionableIndices) this.expandChecked.add(idx);
        }
        this.renderNoteSection();
      });

      const byType = new Map<CRType, number[]>();
      for (const idx of actionableIndices) {
        const type = this.expandCandidates[idx].type;
        let bucket = byType.get(type);
        if (!bucket) {
          bucket = [];
          byType.set(type, bucket);
        }
        bucket.push(idx);
      }
      if (byType.size > 1) {
        for (const [type, indices] of byType) {
          const typeSelected = indices.every((idx) => this.expandChecked.has(idx));
          const typeBtn = toolbar.createEl("button", {
            cls: `cr-btn-link${typeSelected ? " is-active" : ""}`,
            text: `${CR_TYPE_LABELS[type]}（${indices.length}）`,
            attr: { type: "button", "data-expand-select-type": type },
          });
          typeBtn.addEventListener("click", () => {
            if (typeSelected) {
              for (const idx of indices) this.expandChecked.delete(idx);
            } else {
              for (const idx of indices) this.expandChecked.add(idx);
            }
            this.renderNoteSection();
          });
        }
      }

      if (this.expandChecked.size > 0 && !allSelected) {
        const clearBtn = toolbar.createEl("button", {
          cls: "cr-btn-link",
          text: "清空",
          attr: { type: "button", "data-expand-select": "none" },
        });
        clearBtn.addEventListener("click", () => {
          this.expandChecked.clear();
          this.renderNoteSection();
        });
      }
    }

    const list = panel.createDiv({ cls: "cr-expand-list" });
    this.expandCandidates.forEach((candidate, idx) => {
      const disabled = candidate.exists && !candidate.update;
      const checked = this.expandChecked.has(idx);
      const row = list.createDiv({
        cls: `cr-expand-row${disabled ? " is-exists" : ""}${checked ? " is-selected" : ""}`,
      });
      const mainLabel = row.createEl("label", { cls: "cr-expand-row__main" });
      const cb = mainLabel.createEl("input", {
        cls: "cr-compact-check",
        attr: { type: "checkbox" },
      });
      cb.disabled = disabled;
      cb.checked = checked;
      cb.addEventListener("change", () => {
        if (cb.checked) this.expandChecked.add(idx);
        else this.expandChecked.delete(idx);
        this.renderNoteSection();
      });
      const body = mainLabel.createDiv({ cls: "cr-expand-row__body" });
      body.createSpan({ cls: "cr-badge cr-badge--type", text: CR_TYPE_LABELS[candidate.type] });
      const titleEl = body.createSpan({ cls: "cr-expand-row__name" });
      if (candidate.name.chinese && candidate.name.english) {
        titleEl.createSpan({ text: candidate.name.chinese });
        titleEl.createSpan({ cls: "cr-expand-row__en", text: ` (${candidate.name.english})` });
      } else {
        titleEl.setText(formatConceptName(candidate.name));
      }
      const missingEnglish = !candidate.exists && !candidate.name.english.trim();
      if (missingEnglish) {
        body.createSpan({ cls: "cr-badge cr-badge--warn", text: "缺英文名" });
      }
      if (candidate.exists) {
        body.createSpan({ cls: "cr-badge", text: "已存在" });
      }
      if (candidate.update) {
        const { brokenTarget, name, parents } = candidate.update;
        const changes = [
          ...(brokenTarget ? [`链接改为指向「${name}」`] : []),
          ...(parents
            ? [`上级改为：${parents.map((p) => extractLinkTarget(p).split("/").pop()).join("、")}`]
            : []),
        ];
        body.createDiv({ cls: "cr-muted-hint cr-expand-row__update", text: changes.join("；") });
      }
      if (missingEnglish) {
        const enInput = row.createEl("input", {
          cls: "cr-expand-en-input",
          attr: {
            type: "text",
            placeholder: "补充英文名（可选，提交时自动拼为 中文 (English)）",
            "data-expand-en-idx": String(idx),
            "aria-label": `${candidate.name.chinese} 英文名`,
          },
        });
        enInput.value = candidate.name.english;
        enInput.addEventListener("input", () => {
          // 仅就地更新候选对象，避免每次按键重绘销毁输入框焦点。
          candidate.name = { ...candidate.name, english: enInput.value.trim() };
        });
      }
    });

    const selected = this.expandCandidates.filter((_, idx) => this.expandChecked.has(idx));
    const footer = panel.createDiv({ cls: "cr-inline-panel__footer" });
    footer.createSpan({
      cls: "cr-muted-hint",
      text: actionableIndices.length > 0 ? `已选 ${selected.length} / ${actionableIndices.length}` : "全部已在库中",
    });
    const confirmBtn = footer.createEl("button", {
      cls: "mod-cta cr-wb-mini-btn",
      text: `${selected.some((c) => c.update) ? (selected.every((c) => c.update) ? "更新选中" : "创建并更新") : "创建选中"}${selected.length > 0 ? `（${selected.length}）` : ""}`,
      attr: { type: "button" },
    });
    confirmBtn.disabled = selected.length === 0;
    confirmBtn.addEventListener("click", () => {
      void this.submitExpand(file, selected);
    });
  }

  private async submitExpand(file: TFile, selected: ExpandCandidate[]): Promise<void> {
    const result = await this.port.confirmExpand(selected);
    if (!result.ok) {
      this.showNoteFeedback(file, result.error.message, true);
      return;
    }
    const { succeeded, updated, failed } = result.value;
    const feedback = [
      ...(succeeded > 0 ? [`已启动 ${succeeded} 个拓展创建任务。`] : []),
      ...(updated > 0 ? [`已更新 ${updated} 篇已有笔记。`] : []),
      ...failed.map((item) => `「${item.name}」未处理：${item.message}`),
    ].join("");
    if (this.activeFile?.path === file.path && this.inlinePanel === "expand") {
      this.inlinePanel = "none";
    }
    this.showNoteFeedback(file, feedback, failed.length > 0);
  }

  private renderRevisePanel(parent: HTMLElement, file: TFile): void {
    const panel = parent.createDiv({ cls: "cr-inline-panel cr-revise-panel" });
    const head = panel.createDiv({ cls: "cr-inline-panel__head" });
    head.createSpan({ text: "局部修订" });
    const closeBtn = head.createEl("button", {
      cls: "cr-btn-link",
      text: "收起",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => {
      this.inlinePanel = "none";
      this.renderNoteSection();
    });

    const textarea = panel.createEl("textarea", {
      cls: "cr-revise-input",
      attr: {
        rows: "4",
        placeholder: "写下修改要求或粘贴资料摘录（Ctrl/Cmd + Enter 提交）…",
        "aria-label": "局部修订要求",
      },
    });
    const busy = this.reviseBusyPaths.has(file.path);
    textarea.value = this.reviseDrafts.get(file.path) ?? "";
    textarea.disabled = busy;
    textarea.addEventListener("input", () => {
      this.reviseDrafts.set(file.path, textarea.value);
    });
    textarea.addEventListener("keydown", (evt) => {
      if ((evt.ctrlKey || evt.metaKey) && evt.key === "Enter") {
        evt.preventDefault();
        void this.submitPatches(file);
      }
    });

    const footer = panel.createDiv({ cls: "cr-inline-panel__footer" });
    footer.createSpan({ cls: "cr-muted-hint", text: "草稿按笔记自动保留" });
    const submitBtn = footer.createEl("button", {
      cls: "mod-cta cr-wb-mini-btn",
      text: busy ? "正在生成…" : "生成修改建议",
      attr: { type: "button" },
    });
    submitBtn.disabled = busy;
    submitBtn.addEventListener("click", () => {
      void this.submitPatches(file);
    });
  }

  private async submitPatches(file: TFile, issues?: VerifyIssue[]): Promise<void> {
    const path = file.path;
    const busyPaths = issues ? this.verifyFixBusyPaths : this.reviseBusyPaths;
    if (this.activeFile?.path !== path || busyPaths.has(path)) return;
    const instruction = (this.reviseDrafts.get(path) ?? "").trim();
    if (issues ? issues.length === 0 : !instruction) return;

    busyPaths.add(path);
    this.noteFeedback = "";
    this.noteFeedbackError = false;
    this.renderNoteSection();

    let result: Result<VerifyFixResult>;
    try {
      result = issues
        ? await this.port.generateVerifyFix(file, issues)
        : await this.port.generateRevise(file, instruction);
    } catch (cause) {
      result = err("E500_INTERNAL_ERROR", cause instanceof Error ? cause.message : String(cause));
    } finally {
      busyPaths.delete(path);
    }

    const isActive = this.activeFile?.path === file.path;
    if (!result.ok) {
      const message = isActive ? result.error.message : `生成修改建议失败：${result.error.message}`;
      this.showNoteFeedback(file, message, true);
      return;
    }

    if (isActive) this.renderNoteSection();
    new PatchReviewModal(this.app, this.port, {
      title: `${issues ? "审阅核查修复建议" : "审阅局部修订建议"} · ${file.basename}`,
      file,
      expectedRaw: result.value.expectedRaw,
      items: result.value.items,
      markVerifyIndices: issues?.map((issue) => issue.index),
      onApplied: () => {
        if (!issues) this.reviseDrafts.delete(path);
        if (this.activeFile?.path !== file.path) return;
        if (!issues) this.inlinePanel = "none";
        void this.loadActiveNote(file);
      },
    }).open();
  }

  private async triggerVerify(file: TFile): Promise<void> {
    const result = await this.port.startVerify(file);
    this.showNoteFeedback(file, result.ok ? "已加入事实核查队列。" : result.error.message, !result.ok);
  }

  private async triggerCards(file: TFile): Promise<void> {
    const result = await this.port.startCards(file);
    this.showNoteFeedback(file, result.ok ? "记忆卡片任务已入队。" : result.error.message, !result.ok);
    if (result.ok) void this.loadActiveNote(file);
  }

  private renderVerifyIssues(parent: HTMLElement, file: TFile): void {
    const wrap = parent.createDiv({ cls: "cr-verify-issues" });
    const head = wrap.createDiv({ cls: "cr-verify-issues__head" });
    const unchecked = this.verifyIssues.filter((i) => !i.checked);
    head.createSpan({ text: `核查问题（未处理 ${unchecked.length}/${this.verifyIssues.length}）` });

    const writeAvail = this.port.getTaskAvailability("write");
    const busy = this.verifyFixBusyPaths.has(file.path);
    const fixBtn = head.createEl("button", {
      cls: "cr-wb-mini-btn mod-cta",
      text: busy ? "生成中…" : "生成修改建议",
      attr: { type: "button" },
    });
    fixBtn.disabled = busy || unchecked.length === 0 || !writeAvail.available;
    if (!writeAvail.available && writeAvail.reason) fixBtn.title = writeAvail.reason;
    fixBtn.addEventListener("click", () => {
      void this.submitPatches(file, unchecked);
    });

    const list = wrap.createDiv({ cls: "cr-verify-issues__list" });
    for (const issue of this.verifyIssues) {
      const isSelected = this.selectedVerifyIndex === issue.index;
      const row = list.createDiv({
        cls: `cr-verify-issue${issue.checked ? " is-checked" : ""}${isSelected ? " is-selected" : ""}`,
      });
      const cb = row.createEl("input", {
        cls: "cr-compact-check",
        attr: { type: "checkbox", "aria-label": `标记已处理：${issue.title}` },
      });
      cb.checked = issue.checked;
      cb.addEventListener("change", () => {
        void this.toggleIssue(file, issue, cb.checked);
      });

      const titleBtn = row.createEl("button", {
        cls: "cr-verify-issue__title",
        text: issue.title,
        attr: { type: "button" },
      });
      titleBtn.addEventListener("click", () => {
        this.selectedVerifyIndex = issue.index;
        this.renderNoteSection();
        void this.port.jumpToVerifyIssue?.(file, issue);
      });
    }
  }

  private async toggleIssue(file: TFile, issue: VerifyIssue, checked: boolean): Promise<void> {
    const result = await this.port.toggleVerifyIssue(file, issue.index, checked);
    if (!result.ok) {
      new Notice(result.error.message);
    }
    await this.loadActiveNote(file);
  }

  // ==========================================================================
  // Section 3: 任务队列
  // ==========================================================================

  private renderQueueSection(): void {
    const el = this.queueSectionEl;
    if (!el) return;
    el.empty();

    const tasks = this.queueSnapshot.tasks;
    const pausedStages = this.queueSnapshot.pausedStages ?? [];
    const runningCount = tasks.filter((t) => t.state === "running").length;
    const pendingCount = tasks.filter((t) => t.state === "pending").length;
    const failedCount = tasks.filter((t) => t.state === "failed" || t.state === "interrupted").length;

    const header = el.createDiv({ cls: "cr-wb-section__header" });
    const toggle = header.createEl("button", {
      cls: "cr-section-toggle",
      attr: { type: "button", "aria-expanded": String(this.queueExpanded) },
    });
    const summaryBits = [`任务队列（${tasks.length}）`];
    if (runningCount > 0) summaryBits.push(`${runningCount} 进行中`);
    if (pendingCount > 0) summaryBits.push(`${pendingCount} 排队中`);
    if (failedCount > 0) summaryBits.push(`${failedCount} 失败`);
    if (!this.queueSnapshot.paused && pausedStages.length > 0) {
      summaryBits.push(`${pausedStages.length} 阶段暂停`);
    }
    toggle.createSpan({ text: summaryBits.join(" · ") });
    toggle.createSpan({ cls: "cr-chevron", text: this.queueExpanded ? "▾" : "▸" });
    toggle.addEventListener("click", () => {
      this.queueExpanded = !this.queueExpanded;
      this.renderQueueSection();
    });

    const pauseBtn = header.createEl("button", {
      cls: "cr-btn-link",
      text: this.queueSnapshot.paused ? "恢复队列" : "暂停队列",
      attr: { type: "button" },
    });
    pauseBtn.addEventListener("click", () => {
      if (this.queueSnapshot.paused) void this.port.resumeQueue();
      else void this.port.pauseQueue();
    });

    if (!this.queueSnapshot.paused && pausedStages.length > 0) {
      const banner = el.createDiv({ cls: "cr-queue-paused-stages" });
      banner.createSpan({ text: "限流暂停：" });
      for (const stageId of pausedStages) {
        const label = STAGE_LABELS[stageId] ?? stageId;
        const btn = banner.createEl("button", {
          cls: "cr-btn-link",
          text: `恢复${label}`,
          attr: { type: "button", "data-resume-stage": stageId },
        });
        btn.addEventListener("click", () => {
          void this.port.resumeStage?.(stageId);
        });
      }
      if (pausedStages.length > 1) {
        const allBtn = banner.createEl("button", {
          cls: "cr-btn-link",
          text: "恢复全部",
          attr: { type: "button", "data-resume-stage": "all" },
        });
        allBtn.addEventListener("click", () => {
          void this.port.resumeQueue();
        });
      }
    }

    if (!this.queueExpanded) return;

    // 筛选与批量工具栏
    const bar = el.createDiv({ cls: "cr-queue-bar" });
    const tabs = bar.createDiv({ cls: "cr-queue-tabs" });
    const filters: Array<{ key: QueueFilter; label: string }> = [
      { key: "all", label: "全部" },
      { key: "running", label: "进行中" },
      { key: "pending", label: "排队中" },
      { key: "failed", label: "失败" },
    ];
    for (const f of filters) {
      const btn = tabs.createEl("button", {
        cls: `cr-tab${this.queueFilter === f.key ? " is-active" : ""}`,
        text: f.label,
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => {
        this.queueFilter = f.key;
        this.renderQueueSection();
      });
    }

    const bulk = bar.createDiv({ cls: "cr-queue-bulk" });
    if (failedCount > 0) {
      const retryAll = bulk.createEl("button", {
        cls: "cr-btn-link",
        text: "重试失败",
        attr: { type: "button" },
      });
      retryAll.addEventListener("click", () => {
        void this.port.retryAllFailed();
      });
    }
    const clearBtn = bulk.createEl("button", {
      cls: "cr-btn-link",
      text: "清理已完成",
      attr: { type: "button" },
    });
    clearBtn.addEventListener("click", () => {
      void this.port.clearTerminalTasks();
    });

    const filtered = tasks.filter((t) => {
      if (this.queueFilter === "running") return t.state === "running";
      if (this.queueFilter === "pending") return t.state === "pending";
      if (this.queueFilter === "failed") return t.state === "failed" || t.state === "interrupted";
      return true;
    });

    if (filtered.length === 0) {
      el.createDiv({ cls: "cr-wb-calm-line", text: "当前筛选下没有任务。" });
      return;
    }

    const list = el.createDiv({ cls: "cr-queue-list" });
    for (const task of filtered) {
      this.renderTaskRow(list, task);
    }
  }

  private renderTaskRow(list: HTMLElement, task: TaskRecord): void {
    const row = list.createDiv({ cls: `cr-task-row is-${task.state}` });
    row.dataset.taskId = task.id;

    const head = row.createDiv({ cls: "cr-task-row__head" });
    const title = task.noteTitle ?? "未命名笔记";
    head.createSpan({ cls: "cr-task-row__title", text: title, attr: { title } });
    const showProgress = Boolean(task.progressText) && task.state === "running";
    // 写作进行到后续阶段时，进度文字才是当前阶段，不再并列显示起始阶段。
    if (!showProgress) {
      head.createSpan({ cls: "cr-task-row__stage", text: STAGE_LABELS[task.stageId] ?? task.stageId });
    }
    head.createSpan({
      cls: `cr-badge cr-badge--task is-${task.state}`,
      text: TASK_STATE_LABELS[task.state],
    });

    const actions = head.createDiv({ cls: "cr-task-row__actions" });
    if (task.state === "pending" || task.state === "running") {
      const cancelBtn = actions.createEl("button", {
        cls: "cr-btn-link is-danger",
        text: "取消",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        void this.port.cancelTask(task.id);
      });
    } else if (task.state === "failed" || task.state === "interrupted") {
      const retryBtn = actions.createEl("button", {
        cls: "cr-btn-link",
        text: "重试",
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", () => {
        if (task.error?.kind === "uncertain") {
          new ActionConfirmModal(
            this.app,
            "确认重新发送未知请求",
            "上一次请求可能已被服务处理。重新发送可能产生重复内容或重复计费。是否继续？",
            "确认重发",
            () => {
              void this.port.retryTask(task.id, true);
            },
          ).open();
        } else {
          void this.port.retryTask(task.id);
        }
      });
      const removeBtn = actions.createEl("button", {
        cls: "cr-btn-link",
        text: "删除",
        attr: { type: "button" },
      });
      removeBtn.addEventListener("click", () => {
        void this.port.removeTask(task.id);
      });
    } else {
      const removeBtn = actions.createEl("button", {
        cls: "cr-btn-link",
        text: "删除",
        attr: { type: "button" },
      });
      removeBtn.addEventListener("click", () => {
        void this.port.removeTask(task.id);
      });
    }

    if (showProgress) {
      row.createDiv({ cls: "cr-task-row__progress", text: task.progressText });
    }

    if (task.error) {
      const details = row.createEl("details", { cls: "cr-task-error" });
      details.createEl("summary", { text: "错误详情" });
      const body = details.createDiv({ cls: "cr-task-error__body" });
      body.createDiv({ text: `${task.error.code}：${task.error.message}` });
      if (typeof task.error.upstreamStatus === "number") {
        body.createDiv({ text: `上游状态：HTTP ${task.error.upstreamStatus}` });
      }
      if (task.startedAt && task.finishedAt) {
        const elapsed = Math.max(0, Math.round((task.finishedAt - task.startedAt) / 1000));
        body.createDiv({ text: `本次耗时：约 ${elapsed} 秒` });
      }
      body.createDiv({
        cls: "cr-muted-hint",
        text: task.error.kind === "uncertain"
          ? "下一步：先核对服务端记录或账单，确认未处理后再重试。"
          : "下一步：检查服务配置与笔记状态后再重试。",
      });
    }
  }

  // ==========================================================================
  // Section 4: 相似笔记与恢复记录
  // ==========================================================================

  private classifyDuplicateItem(item: DuplicatePairView): { category: DuplicateCategory; lexicalDuplicate: boolean } {
    if (item.category) {
      return { category: item.category, lexicalDuplicate: Boolean(item.lexicalDuplicate) };
    }
    const cls = classifyDuplicatePair({
      nameA: item.nameA,
      nameB: item.nameB,
      parentsA: item.parentsA ?? [],
      parentsB: item.parentsB ?? [],
      similarity: item.pair.similarity,
      hasDraft: Boolean(item.draftStatus),
    });
    return { category: cls.category, lexicalDuplicate: cls.lexicalDuplicate };
  }

  private renderDuplicatesSection(): void {
    const el = this.dupSectionEl;
    if (!el) return;
    el.empty();

    const duplicates = this.port.getPendingDuplicates();
    const recoveries = this.port.getRecoveryOperations();
    const total = duplicates.length + recoveries.length;

    const classified = duplicates.map((item) => ({ item, ...this.classifyDuplicateItem(item) }));
    const likelyCount = classified.filter((entry) => entry.category === "likely-duplicate").length;
    const crossCount = classified.filter((entry) => entry.category === "cross-branch").length;
    const siblingCount = classified.filter((entry) => entry.category === "same-parent").length;

    const header = el.createDiv({ cls: "cr-wb-section__header" });
    const toggle = header.createEl("button", {
      cls: "cr-section-toggle",
      attr: { type: "button", "aria-expanded": String(this.dupExpanded) },
    });
    const summaryBits = [total > 0 ? `相似笔记（${total}）` : "相似笔记"];
    if (likelyCount > 0) summaryBits.push(`疑似重复 ${likelyCount}`);
    if (crossCount > 0) summaryBits.push(`跨分支 ${crossCount}`);
    if (siblingCount > 0) summaryBits.push(`同父 ${siblingCount}`);
    toggle.createSpan({ text: summaryBits.join(" · ") });
    toggle.createSpan({ cls: "cr-chevron", text: this.dupExpanded ? "▾" : "▸" });
    toggle.addEventListener("click", () => {
      this.dupExpanded = !this.dupExpanded;
      this.renderDuplicatesSection();
    });

    if (total === 0) {
      el.createDiv({ cls: "cr-wb-calm-line", text: "暂无相似笔记或待恢复合并。" });
      return;
    }
    if (!this.dupExpanded) return;

    if (recoveries.length > 0) {
      const recWrap = el.createDiv({ cls: "cr-recovery-list" });
      for (const op of recoveries) {
        const card = recWrap.createDiv({ cls: "cr-dup-card is-recovery" });
        card.createDiv({
          cls: "cr-dup-card__names",
          text: `${op.preview.canonical.frontmatter.name} ← ${op.preview.redundant.frontmatter.name}`,
        });
        card.createDiv({
          cls: "cr-dup-card__meta",
          text: `停在：${RECOVERY_PHASE_LABELS[op.phase] ?? op.phase}`,
        });
        const actions = card.createDiv({ cls: "cr-dup-card__actions" });
        const resumeBtn = actions.createEl("button", {
          cls: "mod-cta cr-wb-mini-btn",
          text: "继续合并",
          attr: { type: "button" },
        });
        resumeBtn.addEventListener("click", () => {
          void this.handleResumeRecovery(op.id);
        });
        const discardBtn = actions.createEl("button", {
          cls: "cr-wb-mini-btn",
          text: "放弃并删除",
          attr: { type: "button" },
        });
        discardBtn.addEventListener("click", () => {
          void this.handleDiscardRecovery(op.id);
        });
      }
    }

    if (duplicates.length === 0) return;

    // 用户未手动切页时，若「疑似重复」为空则自动落到有内容的首个分组，避免打开即空白。
    let activeTab = this.dupTab;
    if (!this.dupTabUserChosen && activeTab === "likely" && likelyCount === 0) {
      if (crossCount > 0) activeTab = "cross";
      else if (siblingCount > 0) activeTab = "sibling";
      else activeTab = "all";
    }

    const tabs = el.createDiv({ cls: "cr-dup-tabs" });
    const tabDefs: Array<{ key: "likely" | "cross" | "sibling" | "all"; label: string }> = [
      { key: "likely", label: `疑似重复（${likelyCount}）` },
      { key: "cross", label: `跨分支启发（${crossCount}）` },
      { key: "sibling", label: `同父并列（${siblingCount}）` },
      { key: "all", label: `全部（${duplicates.length}）` },
    ];
    for (const tab of tabDefs) {
      const btn = tabs.createEl("button", {
        cls: `cr-tab${activeTab === tab.key ? " is-active" : ""}`,
        text: tab.label,
        attr: { type: "button", "data-dup-tab": tab.key },
      });
      btn.addEventListener("click", () => {
        this.dupTab = tab.key;
        this.dupTabUserChosen = true;
        this.renderDuplicatesSection();
      });
    }

    const tabEntries = classified.filter((entry) => {
      if (activeTab === "likely") return entry.category === "likely-duplicate";
      if (activeTab === "cross") return entry.category === "cross-branch";
      if (activeTab === "sibling") return entry.category === "same-parent";
      return true;
    });

    const visible = this.dupTypeFilter === "all"
      ? tabEntries
      : tabEntries.filter((entry) => entry.item.pair.type === this.dupTypeFilter);
    const dismissableIds = visible
      .filter((entry) => entry.item.draftStatus !== "generating")
      .map((entry) => entry.item.pair.id);

    const subbar = el.createDiv({ cls: "cr-dup-subbar" });
    const typeSelect = subbar.createEl("select", {
      cls: "cr-dup-type-select",
      attr: { "aria-label": "按类型筛选相似笔记" },
    });
    const allOpt = typeSelect.createEl("option", { text: `全部类型（${tabEntries.length}）`, attr: { value: "all" } });
    allOpt.value = "all";
    allOpt.selected = this.dupTypeFilter === "all";
    for (const type of CR_TYPES) {
      const count = tabEntries.filter((entry) => entry.item.pair.type === type).length;
      const opt = typeSelect.createEl("option", {
        text: `${CR_TYPE_LABELS[type]}（${count}）`,
        attr: { value: type },
      });
      opt.value = type;
      opt.selected = this.dupTypeFilter === type;
    }
    typeSelect.addEventListener("change", () => {
      this.dupTypeFilter = typeSelect.value as CRType | "all";
      this.renderDuplicatesSection();
    });

    const batchBtn = subbar.createEl("button", {
      cls: "cr-btn-link",
      text: `批量忽略本页（${dismissableIds.length}）`,
      attr: { type: "button", "data-dup-batch-dismiss": "1" },
    });
    batchBtn.disabled = dismissableIds.length === 0;
    batchBtn.addEventListener("click", () => {
      new ActionConfirmModal(
        this.app,
        "确认批量忽略",
        `将把当前筛选下的 ${dismissableIds.length} 对相似候选标记为已忽略，不会删除任何笔记。`,
        "确认忽略",
        () => {
          void this.handleBatchDismissDuplicates(dismissableIds);
        },
        false,
      ).open();
    });

    if (visible.length === 0) {
      el.createDiv({ cls: "cr-wb-calm-line", text: "当前分类下没有相似笔记，可切换上方标签查看其他分组。" });
      return;
    }

    const dupList = el.createDiv({ cls: "cr-dup-list" });
    for (const entry of visible) {
      this.renderDuplicateCard(dupList, entry.item, entry.lexicalDuplicate);
    }
  }

  private renderDuplicateCard(list: HTMLElement, item: DuplicatePairView, lexicalDuplicate = false): void {
    const card = list.createDiv({ cls: "cr-dup-card" });
    card.dataset.pairId = item.pair.id;

    const names = card.createDiv({ cls: "cr-dup-card__names" });
    const renderEntry = (name: string, filePath: string, parents?: string[]): void => {
      const entry = names.createDiv({ cls: "cr-dup-card__entry" });
      if (filePath) {
        const linkBtn = entry.createEl("button", {
          cls: "cr-dup-card__link",
          text: name,
          attr: { type: "button", title: filePath },
        });
        linkBtn.addEventListener("click", () => {
          void this.port.openFile?.(filePath);
        });
      } else {
        entry.createSpan({ text: name });
      }
      if (parents && parents.length > 0) {
        entry.createSpan({ cls: "cr-dup-card__parent", text: `← ${parents.join(" / ")}` });
      }
    };
    renderEntry(item.nameA, item.pathA, item.parentsA);
    renderEntry(item.nameB, item.pathB, item.parentsB);

    const actions = card.createDiv({ cls: "cr-dup-card__actions" });
    actions.createSpan({
      cls: "cr-badge cr-badge--type",
      text: CR_TYPE_LABELS[item.pair.type],
    });
    actions.createSpan({
      cls: "cr-badge cr-badge--sim",
      text: `${Math.round(item.pair.similarity * 100)}%`,
    });
    if (lexicalDuplicate) {
      actions.createSpan({
        cls: "cr-badge cr-badge--warn",
        text: "重名",
      });
    }

    if (item.draftStatus) {
      actions.createSpan({
        cls: `cr-badge ${item.draftStatus === "ready" ? "cr-badge--ready" : "cr-badge--running"}`,
        text: item.draftStatus === "ready" ? "待审阅" : "生成中",
      });
    }

    // 生成期间没有可审阅的内容，取消入口在任务队列。
    if (item.draftStatus !== "generating") {
      const mergeBtn = actions.createEl("button", {
        cls: "mod-cta cr-wb-mini-btn",
        text: item.draftStatus === "ready" ? "查看合并稿" : "合并",
        attr: { type: "button" },
      });
      mergeBtn.addEventListener("click", () => {
        new MergeModal(this.app, this.port, {
          pair: item,
          onMerged: () => this.renderDuplicatesSection(),
        }).open();
      });
    }

    const dismissBtn = actions.createEl("button", {
      cls: "cr-wb-mini-btn",
      text: "忽略",
      attr: { type: "button" },
    });
    dismissBtn.addEventListener("click", () => {
      void this.handleDismissDuplicate(item.pair.id);
    });
  }

  private async handleDismissDuplicate(pairId: string): Promise<void> {
    const result = await this.port.dismissDuplicate(pairId);
    if (!result.ok) {
      new Notice(result.error.message);
      return;
    }
    this.renderDuplicatesSection();
  }

  private async handleBatchDismissDuplicates(pairIds: readonly string[]): Promise<void> {
    if (pairIds.length === 0) return;
    if (this.port.dismissDuplicates) {
      const result = await this.port.dismissDuplicates(pairIds);
      if (!result.ok) {
        new Notice(result.error.message);
        return;
      }
      new Notice(`已忽略 ${result.value} 对相似候选。`);
    } else {
      let dismissed = 0;
      for (const id of pairIds) {
        const res = await this.port.dismissDuplicate(id);
        if (!res.ok) {
          new Notice(res.error.message);
          break;
        }
        dismissed += 1;
      }
      new Notice(`已忽略 ${dismissed} 对相似候选。`);
    }
    this.renderDuplicatesSection();
  }

  private async handleResumeRecovery(opId: string): Promise<void> {
    const result = await this.port.resumeMerge(opId);
    if (!result.ok) new Notice(result.error.message);
    else new Notice("恢复记录已更新。");
    this.renderDuplicatesSection();
  }

  private async handleDiscardRecovery(opId: string): Promise<void> {
    const result = await this.port.discardRecovery(opId);
    if (!result.ok) new Notice(result.error.message);
    else new Notice("已放弃恢复记录。");
    this.renderDuplicatesSection();
  }
}
