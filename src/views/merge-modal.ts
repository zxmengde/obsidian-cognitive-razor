/**
 * 重复笔记合并弹窗（基于 Obsidian 原生 Modal）。
 * 流程：影响预览 -> 生成合并稿（可关闭并在队列继续）-> 通俗结论与可折叠对照审阅 -> 分阶段提交进度。
 */

import { type App, Modal, Notice } from "obsidian";
import type {
  DuplicateMergeDraft,
  DuplicateMergeImpact,
  DuplicateMergeOperation,
  DuplicateMergePhase,
  DuplicateMergePreview,
} from "../shared/types";
import { stripVerifyReport } from "../shared/utils";
import type { DuplicatePairView, MergeReviewResult, WorkbenchPort } from "./port";

export interface MergeModalOptions {
  pair: DuplicatePairView;
  initialPreview?: DuplicateMergePreview;
  onMerged?: (operation: DuplicateMergeOperation) => void;
}

const PHASE_TEXT: Record<DuplicateMergePhase, string> = {
  prepared: "正在准备合并…",
  "canonical-written": "正在写入主笔记…",
  "links-repaired": "正在修复反链…",
  "redundant-trash-pending": "正在移入回收站…",
  "redundant-trashed": "已移入回收站，正在收尾…",
  completed: "合并完成",
  failed: "合并中断，已保留恢复记录",
};

function extractSourceBody(raw: string): string {
  const withoutFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  return stripVerifyReport(withoutFrontmatter).trim();
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export class MergeModal extends Modal {
  private step: "impact" | "generating" | "review" | "confirming" = "impact";
  private canonicalNodeId: string;
  private impact: DuplicateMergeImpact | null = null;
  private impactLoading = false;
  private preview: DuplicateMergePreview | null = null;
  private draftTaskId: string | null = null;
  private startedAt = 0;
  private elapsedTimer: number | null = null;
  private queueUnsub: (() => void) | null = null;
  private confirmPhase: DuplicateMergePhase = "prepared";
  private sourceView: "canonical" | "redundant" = "canonical";
  private feedback = "";
  private feedbackError = false;
  private closed = false;
  private lockingFields = false;

  // 可编辑合并稿字段（在审阅态保持与用户编辑同步）
  private draftName = "";
  private draftAliases = "";
  private draftTags = "";
  private draftParents = "";
  private draftBody = "";

  // DOM 句柄（用于原地刷新计时、覆盖率提示和阶段文案）
  private timerEl: HTMLElement | null = null;
  private checkSummaryEl: HTMLElement | null = null;
  private sourcePanelEl: HTMLElement | null = null;
  private phaseEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly port: WorkbenchPort,
    private readonly options: MergeModalOptions,
  ) {
    super(app);
    this.canonicalNodeId = options.initialPreview?.canonical.nodeId ?? options.pair.pair.nodeIdA;
    if (options.initialPreview) {
      this.applyPreview(options.initialPreview);
      this.step = "review";
    }
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass("cr-modal", "cr-merge-modal");
    this.titleEl.setText("处理重复笔记");

    this.queueUnsub = this.port.subscribeQueue(() => this.onQueueUpdated());

    if (this.options.initialPreview) {
      void this.loadImpact();
      this.render();
      return;
    }

    // 重开弹窗时自动接上正在进行或已完成的合并稿任务。
    const draftStatus = this.port.getMergeDraft(this.options.pair.pair.id);
    if (draftStatus.state === "generating") {
      this.step = "generating";
      this.draftTaskId = draftStatus.taskId ?? null;
      this.startedAt = draftStatus.startedAt ?? Date.now();
      this.startTimer();
      this.render();
      return;
    }
    if (draftStatus.state === "ready" && draftStatus.preview) {
      this.canonicalNodeId = draftStatus.preview.canonical.nodeId;
      this.applyPreview(draftStatus.preview);
      this.step = "review";
      void this.loadImpact();
      this.render();
      return;
    }

    this.step = "impact";
    this.render();
    void this.loadImpact();
  }

  onClose(): void {
    this.closed = true;
    this.stopTimer();
    this.queueUnsub?.();
    this.queueUnsub = null;
    this.contentEl.empty();
  }

  private applyPreview(preview: DuplicateMergePreview): void {
    this.preview = preview;
    this.draftName = preview.draft.name;
    this.draftAliases = preview.draft.aliases.join(", ");
    this.draftTags = preview.draft.tags.join(", ");
    this.draftParents = preview.draft.parents.join("\n");
    this.draftBody = preview.draft.body;
  }

  private async loadImpact(): Promise<void> {
    this.impactLoading = true;
    this.feedback = "";
    this.feedbackError = false;
    if (this.step === "impact") this.render();

    const targetCanonical = this.canonicalNodeId;
    const result = await this.port.previewMergeImpact(this.options.pair.pair.id, targetCanonical);
    if (this.closed || targetCanonical !== this.canonicalNodeId) return;

    this.impactLoading = false;
    if (!result.ok) {
      this.impact = null;
      this.feedback = result.error.message;
      this.feedbackError = true;
    } else {
      this.impact = result.value;
    }
    if (this.step === "impact") this.render();
    else if (this.step === "review") this.render();
  }

  private onQueueUpdated(): void {
    if (this.closed || this.step !== "generating") return;
    const status = this.port.getMergeDraft(this.options.pair.pair.id);
    if (status.state === "ready" && status.preview) {
      this.stopTimer();
      this.canonicalNodeId = status.preview.canonical.nodeId;
      this.applyPreview(status.preview);
      this.step = "review";
      this.feedback = "";
      this.feedbackError = false;
      void this.loadImpact();
      this.render();
      return;
    }
    if (status.state === "failed") {
      this.stopTimer();
      this.step = "impact";
      this.feedback = status.errorMessage ?? "合并稿生成失败";
      this.feedbackError = true;
      this.render();
      return;
    }
    if (status.state === "cancelled") {
      this.stopTimer();
      this.step = "impact";
      this.feedback = "合并稿生成已取消，可以重新生成。";
      this.feedbackError = false;
      this.render();
    }
  }

  private startTimer(): void {
    this.stopTimer();
    this.elapsedTimer = window.setInterval(() => {
      if (this.timerEl && this.step === "generating") {
        const seconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
        this.timerEl.setText(`正在生成合并稿 · 已用 ${seconds} 秒`);
      }
    }, 1000);
  }

  private stopTimer(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private async startGeneration(): Promise<void> {
    if (!this.impact || this.impactLoading) return;
    this.feedback = "";
    this.feedbackError = false;

    const result = await this.port.startMergeDraft(this.options.pair.pair.id, this.canonicalNodeId);
    if (this.closed) return;
    if (!result.ok) {
      this.feedback = result.error.message;
      this.feedbackError = true;
      this.render();
      return;
    }

    this.draftTaskId = result.value.taskId;
    this.startedAt = Date.now();
    this.step = "generating";
    this.startTimer();
    this.render();
    // 若底层同步完成，立即同步状态。
    this.onQueueUpdated();
  }

  private async cancelGeneration(): Promise<void> {
    if (!this.draftTaskId) return;
    await this.port.cancelTask(this.draftTaskId);
    this.stopTimer();
    this.draftTaskId = null;
    this.step = "impact";
    this.feedback = "合并稿生成已取消，可以重新生成。";
    this.feedbackError = false;
    this.render();
  }

  private async submitConfirm(): Promise<void> {
    if (!this.preview || this.lockingFields) return;
    const editedDraft: DuplicateMergeDraft = {
      ...this.preview.draft,
      name: this.draftName.trim() || this.preview.draft.name,
      aliases: splitList(this.draftAliases),
      tags: splitList(this.draftTags),
      parents: splitLines(this.draftParents),
      body: this.draftBody,
    };

    this.lockingFields = true;
    this.confirmPhase = "prepared";
    this.step = "confirming";
    this.feedback = "";
    this.feedbackError = false;
    this.render();

    const result = await this.port.confirmMerge(
      this.options.pair.pair.id,
      this.preview,
      editedDraft,
      (phase) => {
        this.confirmPhase = phase;
        if (this.phaseEl) {
          this.phaseEl.setText(PHASE_TEXT[phase] ?? phase);
        }
      },
    );

    this.lockingFields = false;
    if (this.closed) return;

    if (!result.ok) {
      this.step = "review";
      this.feedback = result.error.message;
      this.feedbackError = true;
      this.render();
      return;
    }

    new Notice("重复笔记已合并，冗余笔记已移入回收站。");
    this.options.onMerged?.(result.value);
    this.close();
  }

  private computeReviews(): { canonical: MergeReviewResult; redundant: MergeReviewResult } | null {
    if (!this.preview) return null;
    return {
      canonical: this.port.analyzeMergeReview(
        extractSourceBody(this.preview.canonical.content ?? ""),
        this.draftBody,
      ),
      redundant: this.port.analyzeMergeReview(
        extractSourceBody(this.preview.redundant.content ?? ""),
        this.draftBody,
      ),
    };
  }

  private render(): void {
    this.contentEl.empty();
    this.contentEl.addClass("cr-merge-modal__body");
    this.timerEl = null;
    this.checkSummaryEl = null;
    this.sourcePanelEl = null;
    this.phaseEl = null;

    if (this.step === "impact") {
      this.renderImpactStep();
    } else if (this.step === "generating") {
      this.renderGeneratingStep();
    } else if (this.step === "review") {
      this.renderReviewStep();
    } else {
      this.renderConfirmingStep();
    }

    if (this.feedback) {
      const alert = this.contentEl.createDiv({
        cls: `cr-inline-alert${this.feedbackError ? " is-error" : ""}`,
        text: this.feedback,
      });
      alert.setAttribute("role", this.feedbackError ? "alert" : "status");
    }
  }

  private renderImpactStep(): void {
    const { pair, nameA, nameB, pathA, pathB } = this.options.pair;
    this.contentEl.createEl("p", {
      cls: "cr-merge-lead",
      text: "选择要保留的笔记。另一篇的独有内容会并入它，然后移入回收站。",
    });

    const choices = this.contentEl.createDiv({ cls: "cr-merge-choices" });
    const renderChoice = (nodeId: string, name: string, path: string) => {
      const selected = this.canonicalNodeId === nodeId;
      const card = choices.createDiv({ cls: `cr-merge-choice${selected ? " is-selected" : ""}` });
      const label = card.createEl("label", { cls: "cr-merge-choice__label" });
      const radio = label.createEl("input", {
        attr: {
          type: "radio",
          name: "cr-merge-canonical",
          value: nodeId,
        },
      });
      radio.checked = selected;
      radio.addEventListener("change", () => {
        if (!radio.checked || this.canonicalNodeId === nodeId) return;
        this.canonicalNodeId = nodeId;
        void this.loadImpact();
      });
      const textWrap = label.createDiv({ cls: "cr-merge-choice__text" });
      textWrap.createDiv({ cls: "cr-merge-choice__name", text: name });
      textWrap.createDiv({ cls: "cr-merge-choice__path", text: path });

      if (this.port.openFile) {
        const openBtn = card.createEl("button", {
          cls: "cr-btn-link",
          text: "打开笔记",
          attr: { type: "button" },
        });
        openBtn.addEventListener("click", (evt) => {
          evt.preventDefault();
          void this.port.openFile?.(path);
        });
      }
    };

    renderChoice(pair.nodeIdA, nameA, pathA);
    renderChoice(pair.nodeIdB, nameB, pathB);

    const box = this.contentEl.createDiv({ cls: "cr-merge-impact" });
    box.createEl("h4", { text: "确认合并范围" });
    if (this.impactLoading) {
      box.createDiv({ cls: "cr-merge-impact__pending", text: "正在核对两篇笔记与被引用的位置…" });
    } else if (this.impact) {
      const rows = box.createEl("dl", { cls: "cr-merge-impact__grid" });
      rows.createEl("dt", { text: "保留并改写" });
      rows.createEl("dd", { text: this.impact.canonical.name });
      rows.createEl("dt", { text: "移入回收站" });
      rows.createEl("dd", { text: this.impact.redundant.name });
      rows.createEl("dt", { text: "将被改写链接的笔记" });
      if (this.impact.linkedPaths.length === 0) {
        rows.createEl("dd", { text: "没有其他笔记链接到这两篇笔记" });
      } else {
        const dd = rows.createEl("dd");
        dd.createSpan({
          text: `${this.impact.linkedPaths.length} 篇（共 ${this.impact.linkReplacements} 处链接）`,
        });
        const list = dd.createEl("ul", { cls: "cr-merge-impact__links" });
        for (const p of this.impact.linkedPaths.slice(0, 6)) {
          list.createEl("li", { text: p });
        }
        if (this.impact.linkedPaths.length > 6) {
          list.createEl("li", {
            cls: "is-muted",
            text: `另有 ${this.impact.linkedPaths.length - 6} 篇`,
          });
        }
      }
      if (this.impact.ambiguousLinks.length > 0) {
        rows.createEl("dt", { text: "跳过的歧义链接" });
        rows.createEl("dd", { text: `${this.impact.ambiguousLinks.length} 处` });
      }
      box.createEl("p", {
        cls: "cr-merge-impact__backup",
        text: "备份并重置只保存插件设置和运行数据，不包含笔记正文；合并前请自行备份涉及的两篇笔记。这一步只核对范围，不写入文件。",
      });
    } else {
      box.createDiv({ cls: "cr-merge-impact__pending is-muted", text: "尚未取得合并范围预览。" });
    }

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan();
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const startBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "生成合并稿",
      attr: { type: "button" },
    });
    startBtn.disabled = this.impactLoading || !this.impact;
    startBtn.addEventListener("click", () => {
      void this.startGeneration();
    });
  }

  private renderGeneratingStep(): void {
    const box = this.contentEl.createDiv({ cls: "cr-merge-generating" });
    const seconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    this.timerEl = box.createDiv({
      cls: "cr-merge-generating__state",
      text: `正在生成合并稿 · 已用 ${seconds} 秒`,
    });
    box.createEl("p", {
      cls: "cr-merge-generating__hint",
      text: "可以关闭此窗口，生成在任务队列中继续；完成后再点“合并”查看合并稿。",
    });

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan();
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const closeBtn = actions.createEl("button", { text: "后台继续", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());
    const cancelBtn = actions.createEl("button", {
      cls: "mod-warning",
      text: "取消生成",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void this.cancelGeneration();
    });
  }

  private renderReviewStep(): void {
    if (!this.preview) return;
    const reviews = this.computeReviews();
    const keepName = this.preview.canonical.frontmatter.name || this.options.pair.nameA;
    const trashName = this.preview.redundant.frontmatter.name || this.options.pair.nameB;
    const linkFiles = this.impact?.linkedPaths.length ?? this.preview.linkRepairPlan.entries.length;
    const linkCount = this.impact?.linkReplacements ?? this.preview.linkRepairPlan.replacementCount;

    // 1. 通俗结论（默认可见，保持界面清爽）
    this.checkSummaryEl = this.contentEl.createEl("p", { cls: "cr-merge-check" });
    this.updateCheckSummary(reviews);

    // 2. 冲突提示（如有）
    if (this.preview.draft.conflicts.length > 0) {
      const conflicts = this.contentEl.createEl("section", {
        cls: "cr-merge-conflicts",
        attr: { "aria-label": "两篇说法不同的地方" },
      });
      conflicts.createEl("h4", { text: "两篇说法不同的地方" });
      conflicts.createEl("p", { text: "仅供了解，不需要你判断，也不影响合并。" });
      const list = conflicts.createEl("ul");
      for (const conflict of this.preview.draft.conflicts) {
        list.createEl("li", { text: conflict });
      }
    }

    // 3. 默认折叠的合并稿编辑与并排原文对照
    const details = this.contentEl.createEl("details", { cls: "cr-merge-details" });
    details.createEl("summary", { text: "查看或修改合并稿，对照原文" });

    const reviewGrid = details.createDiv({ cls: "cr-merge-review" });
    const draftPane = reviewGrid.createDiv({ cls: "cr-merge-draft" });

    const addTextField = (
      labelText: string,
      value: string,
      onInput: (val: string) => void,
    ): HTMLInputElement => {
      const label = draftPane.createEl("label", { cls: "cr-field" });
      label.createSpan({ text: labelText });
      const input = label.createEl("input", { attr: { type: "text" } });
      input.value = value;
      input.disabled = this.lockingFields;
      input.addEventListener("input", () => onInput(input.value));
      return input;
    };

    addTextField("名称", this.draftName, (val) => {
      this.draftName = val;
    });
    addTextField("别名（逗号分隔）", this.draftAliases, (val) => {
      this.draftAliases = val;
    });
    addTextField("标签（逗号分隔）", this.draftTags, (val) => {
      this.draftTags = val;
    });

    const parentsLabel = draftPane.createEl("label", { cls: "cr-field" });
    parentsLabel.createSpan({ text: "父概念（每行一个）" });
    const parentsArea = parentsLabel.createEl("textarea", {
      attr: { rows: "2" },
    });
    parentsArea.value = this.draftParents;
    parentsArea.disabled = this.lockingFields;
    parentsArea.addEventListener("input", () => {
      this.draftParents = parentsArea.value;
    });

    const bodyLabel = draftPane.createEl("label", { cls: "cr-field" });
    bodyLabel.createSpan({ text: "合并正文" });
    const bodyArea = bodyLabel.createEl("textarea", {
      cls: "cr-merge-body-input",
      attr: { rows: "14" },
    });
    bodyArea.value = this.draftBody;
    bodyArea.disabled = this.lockingFields;
    bodyArea.addEventListener("input", () => {
      this.draftBody = bodyArea.value;
      const nextReviews = this.computeReviews();
      this.updateCheckSummary(nextReviews);
      this.renderSourcePanel(nextReviews, keepName, trashName);
    });

    this.sourcePanelEl = reviewGrid.createDiv({ cls: "cr-merge-source" });
    this.renderSourcePanel(reviews, keepName, trashName);

    // 4. 底部操作区：一句话改动摘要 + 危险确认按钮
    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer cr-merge-footer" });
    const summaryText = linkCount > 0
      ? `确认后会把合并稿写入“${keepName}”，将 ${linkFiles} 篇笔记中的 ${linkCount} 处链接改为指向它，显示的旧笔记名也一并更换，再把“${trashName}”移入回收站。`
      : `确认后会把合并稿写入“${keepName}”，再把“${trashName}”移入回收站。没有其他笔记链接到后者。`;
    footer.createEl("p", { cls: "cr-merge-summary", text: summaryText });

    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", { text: "取消", attr: { type: "button" } });
    cancelBtn.disabled = this.lockingFields;
    cancelBtn.addEventListener("click", () => this.close());

    const regenBtn = actions.createEl("button", {
      text: "重新生成合并稿",
      attr: { type: "button" },
    });
    regenBtn.disabled = this.lockingFields;
    regenBtn.addEventListener("click", () => {
      this.preview = null;
      this.step = "impact";
      this.feedback = "";
      this.render();
      void this.loadImpact();
    });

    const confirmBtn = actions.createEl("button", {
      cls: "mod-warning",
      text: "写入并移入回收站",
      attr: { type: "button" },
    });
    confirmBtn.disabled = this.lockingFields;
    confirmBtn.addEventListener("click", () => {
      void this.submitConfirm();
    });
  }

  private updateCheckSummary(
    reviews: { canonical: MergeReviewResult; redundant: MergeReviewResult } | null,
  ): void {
    if (!this.checkSummaryEl || !reviews) return;
    const missingTotal = reviews.canonical.missingLines + reviews.redundant.missingLines;
    const missingFactsTotal =
      reviews.canonical.missingFacts.length + reviews.redundant.missingFacts.length;
    if (missingTotal + missingFactsTotal > 0) {
      this.checkSummaryEl.setText(
        `已按文字比对，原文有 ${missingTotal} 行内容、${missingFactsTotal} 处公式、链接或数值可能没有写进合并稿。展开下面的对照可以看到具体位置；合并后原文仍能从回收站找回。`,
      );
    } else {
      this.checkSummaryEl.setText("已按文字比对，两篇原文的各行内容都能在合并稿中找到。");
    }
  }

  private renderSourcePanel(
    reviews: { canonical: MergeReviewResult; redundant: MergeReviewResult } | null,
    keepName: string,
    trashName: string,
  ): void {
    if (!this.sourcePanelEl || !reviews) return;
    this.sourcePanelEl.empty();

    const tabs = this.sourcePanelEl.createDiv({ cls: "cr-merge-source__tabs" });
    const keepTab = tabs.createEl("button", {
      cls: `cr-tab${this.sourceView === "canonical" ? " is-active" : ""}`,
      text: `保留：${keepName}`,
      attr: { type: "button" },
    });
    keepTab.addEventListener("click", () => {
      this.sourceView = "canonical";
      this.renderSourcePanel(this.computeReviews(), keepName, trashName);
    });

    const trashTab = tabs.createEl("button", {
      cls: `cr-tab${this.sourceView === "redundant" ? " is-active" : ""}`,
      text: `移入回收站：${trashName}`,
      attr: { type: "button" },
    });
    trashTab.addEventListener("click", () => {
      this.sourceView = "redundant";
      this.renderSourcePanel(this.computeReviews(), keepName, trashName);
    });

    const active = reviews[this.sourceView];
    const hint = active.missingLines > 0
      ? `${active.missingLines} 行在合并稿中可能缺失，已在原文中标出。`
      : "原文各行都能在合并稿中找到对应内容。";
    this.sourcePanelEl.createDiv({ cls: "cr-merge-source__hint", text: hint });

    if (active.missingFacts.length > 0) {
      const factBox = this.sourcePanelEl.createDiv({ cls: "cr-merge-source__facts" });
      factBox.createSpan({ cls: "cr-merge-source__facts-label", text: "合并稿中找不到：" });
      for (const fact of active.missingFacts) {
        factBox.createEl("code", { cls: "cr-merge-fact", text: fact });
      }
    }

    const linesEl = this.sourcePanelEl.createDiv({ cls: "cr-merge-source__lines" });
    for (const line of active.lines) {
      linesEl.createDiv({
        cls: `cr-merge-source__line${line.missing ? " is-missing" : ""}`,
        text: line.text || " ",
      });
    }

    this.sourcePanelEl.createDiv({
      cls: "cr-merge-source__footnote",
      text: "标记按字面覆盖判断，只用于复核，不代表语义已核对。",
    });
  }

  private renderConfirmingStep(): void {
    const box = this.contentEl.createDiv({ cls: "cr-merge-generating" });
    this.phaseEl = box.createDiv({
      cls: "cr-merge-generating__state",
      text: PHASE_TEXT[this.confirmPhase] ?? "正在执行合并…",
    });
    box.createEl("p", {
      cls: "cr-merge-generating__hint",
      text: "完成后窗口会自动关闭，后台语义索引不会阻塞此操作。",
    });
  }
}
