/**
 * 局部修改审阅弹窗（事实核查修复与局部修订共用）。
 * 继承 Obsidian 原生 Modal，自动挂载到当前窗口并支持主窗口与独立弹窗窗口。
 */

import { type App, Modal, Notice, type TFile } from "obsidian";
import type { PatchPreviewItem } from "../shared/types";
import { fullySelectedIssues } from "../shared/utils";
import type { WorkbenchPort } from "./port";

export interface PatchReviewModalOptions {
  title: string;
  file: TFile;
  expectedRaw: string;
  items: PatchPreviewItem[];
  markVerifyIndices?: number[];
  onApplied?: (appliedCount: number) => void;
}

export class PatchReviewModal extends Modal {
  private items: PatchPreviewItem[];
  private applying = false;
  private feedbackEl: HTMLElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private selectAllCheckbox: HTMLInputElement | null = null;

  constructor(
    app: App,
    private readonly port: WorkbenchPort,
    private readonly options: PatchReviewModalOptions,
  ) {
    super(app);
    this.items = options.items.map((item) => ({
      ...item,
      selected: item.applicable ? item.selected : false,
    }));
  }

  onOpen(): void {
    this.modalEl.addClass("cr-modal", "cr-patch-modal");
    this.titleEl.setText(this.options.title);
    this.contentEl.empty();
    this.contentEl.addClass("cr-patch-modal__body");

    const applicableCount = this.items.filter((i) => i.applicable).length;
    const skippedCount = this.items.length - applicableCount;

    const summaryBar = this.contentEl.createDiv({ cls: "cr-patch-summary" });
    summaryBar.createSpan({
      cls: "cr-patch-summary__text",
      text: `共 ${this.items.length} 条建议 · 可应用 ${applicableCount} 条 · 已跳过 ${skippedCount} 条`,
    });

    if (applicableCount > 0) {
      const selectAllWrap = summaryBar.createEl("label", { cls: "cr-patch-select-all" });
      this.selectAllCheckbox = selectAllWrap.createEl("input", {
        attr: { type: "checkbox" },
      });
      this.selectAllCheckbox.checked = this.items
        .filter((i) => i.applicable)
        .every((i) => i.selected);
      selectAllWrap.createSpan({ text: "全选可应用项" });
      this.selectAllCheckbox.addEventListener("change", () => {
        const checked = this.selectAllCheckbox?.checked ?? false;
        this.items.forEach((item) => {
          if (item.applicable) item.selected = checked;
        });
        this.syncCheckboxes();
      });
    }

    const listEl = this.contentEl.createDiv({ cls: "cr-patch-list" });
    if (this.items.length === 0) {
      listEl.createDiv({ cls: "cr-empty-state", text: "没有可展示的修改建议。" });
    } else {
      this.items.forEach((item, idx) => this.renderPatchCard(listEl, item, idx));
    }

    this.feedbackEl = this.contentEl.createDiv({ cls: "cr-inline-alert" });
    this.feedbackEl.hidden = true;

    const footer = this.contentEl.createDiv({ cls: "cr-modal-footer" });
    footer.createSpan({
      cls: "cr-modal-footer__hint",
      text: "按 Ctrl/Cmd + Enter 应用选中项；frontmatter 与核查报告不受影响。",
    });
    const actions = footer.createDiv({ cls: "cr-modal-footer__actions" });
    const cancelBtn = actions.createEl("button", {
      text: "取消",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      if (!this.applying) this.close();
    });

    this.applyBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "应用选中修改",
      attr: { type: "button" },
    });
    this.applyBtn.addEventListener("click", () => {
      void this.submit();
    });
    this.updateApplyButton();

    this.contentEl.addEventListener("keydown", this.onKeyDown);
  }

  onClose(): void {
    this.contentEl.removeEventListener("keydown", this.onKeyDown);
    this.contentEl.empty();
  }

  private readonly onKeyDown = (evt: KeyboardEvent): void => {
    if ((evt.ctrlKey || evt.metaKey) && evt.key === "Enter") {
      evt.preventDefault();
      void this.submit();
    }
  };

  private renderPatchCard(parent: HTMLElement, item: PatchPreviewItem, idx: number): void {
    const card = parent.createDiv({
      cls: `cr-patch-card${item.applicable ? "" : " is-skipped"}`,
    });
    card.dataset.patchIndex = String(idx);

    const head = card.createDiv({ cls: "cr-patch-card__head" });
    const label = head.createEl("label", { cls: "cr-patch-card__check" });
    const checkbox = label.createEl("input", {
      attr: {
        type: "checkbox",
        "data-patch-checkbox": String(idx),
      },
    });
    checkbox.checked = item.applicable && item.selected;
    checkbox.disabled = !item.applicable;
    checkbox.addEventListener("change", () => {
      item.selected = checkbox.checked;
      this.updateSelectAllState();
      this.updateApplyButton();
    });

    const reasonText = item.patch.reason || `修改 #${idx + 1}`;
    label.createSpan({ cls: "cr-patch-card__reason", text: reasonText });

    if (!item.applicable) {
      head.createSpan({
        cls: "cr-badge cr-badge--warning",
        text: item.skipReason ?? "不可自动应用",
      });
    } else if (typeof item.patch.issueIndex === "number") {
      head.createSpan({
        cls: "cr-badge",
        text: `问题 #${item.patch.issueIndex}`,
      });
    }

    const diff = card.createDiv({ cls: "cr-patch-diff" });
    const delBlock = diff.createDiv({ cls: "cr-patch-diff__side is-del" });
    delBlock.createSpan({ cls: "cr-patch-diff__label", text: "原文" });
    delBlock.createEl("pre", { text: item.patch.original });

    const insBlock = diff.createDiv({ cls: "cr-patch-diff__side is-ins" });
    insBlock.createSpan({ cls: "cr-patch-diff__label", text: "改为" });
    insBlock.createEl("pre", { text: item.patch.replacement });
  }

  private syncCheckboxes(): void {
    const boxes = this.contentEl.querySelectorAll<HTMLInputElement>("input[data-patch-checkbox]");
    boxes.forEach((box) => {
      const idx = Number(box.dataset.patchCheckbox);
      const item = this.items[idx];
      if (item && item.applicable) box.checked = item.selected;
    });
    this.updateApplyButton();
  }

  private updateSelectAllState(): void {
    if (!this.selectAllCheckbox) return;
    const applicable = this.items.filter((i) => i.applicable);
    this.selectAllCheckbox.checked = applicable.length > 0 && applicable.every((i) => i.selected);
  }

  private updateApplyButton(): void {
    if (!this.applyBtn) return;
    const selectedCount = this.items.filter((i) => i.applicable && i.selected).length;
    this.applyBtn.disabled = this.applying || selectedCount === 0;
    this.applyBtn.textContent = selectedCount > 0 ? `应用选中修改（${selectedCount}）` : "应用选中修改";
  }

  private setFeedback(message: string): void {
    if (!this.feedbackEl) return;
    this.feedbackEl.hidden = !message;
    this.feedbackEl.setText(message);
    this.feedbackEl.addClass("is-error");
  }

  private async submit(): Promise<void> {
    if (this.applying) return;
    const selected = this.items.filter((i) => i.applicable && i.selected);
    if (selected.length === 0) return;

    this.applying = true;
    this.setFeedback("");
    this.updateApplyButton();

    const complete = fullySelectedIssues(this.items);
    const result = await this.port.applyPatches(
      this.options.file,
      this.options.expectedRaw,
      selected,
      this.options.markVerifyIndices?.filter((index) => complete.has(index)),
    );

    this.applying = false;
    this.updateApplyButton();

    if (!result.ok) {
      this.setFeedback(result.error.message);
      return;
    }

    new Notice(`已应用 ${result.value.appliedCount} 条修改。`);
    this.options.onApplied?.(result.value.appliedCount);
    this.close();
  }
}
