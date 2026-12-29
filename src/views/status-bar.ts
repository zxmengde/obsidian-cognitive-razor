/**
 * Obsidian 状态栏实时指示器。
 * 仅在有进行中、失败或待处理相似笔记时显示数量，点击可打开工作台。
 */

import { setIcon } from "obsidian";
import { STAGE_LABELS } from "../shared/stages";
import type { QueueSnapshot } from "../shared/types";
import type { WorkbenchPort } from "./port";

export class StatusBarController {
  private readonly itemEl: HTMLElement;
  private readonly iconEl: HTMLElement;
  private readonly textEl: HTMLElement;
  private readonly unsubs: Array<() => void> = [];
  private readonly onClick: () => void;

  constructor(
    itemEl: HTMLElement,
    private readonly port: WorkbenchPort,
    private readonly onOpenWorkbench: () => void,
  ) {
    this.itemEl = itemEl;
    this.itemEl.addClass("cr-status-bar");
    this.itemEl.setAttribute("role", "button");
    this.itemEl.setAttribute("aria-label", "打开 Cognitive Razor 工作台");
    this.itemEl.setAttribute("tabindex", "0");

    this.iconEl = this.itemEl.createSpan({ cls: "cr-status-bar__icon" });
    setIcon(this.iconEl, "sparkles");
    this.textEl = this.itemEl.createSpan({ cls: "cr-status-bar__text" });

    this.onClick = () => this.onOpenWorkbench();
    this.itemEl.addEventListener("click", this.onClick);
    this.itemEl.addEventListener("keydown", this.onKeyDown);

    this.unsubs.push(this.port.subscribeQueue(() => this.refresh()));
    this.unsubs.push(this.port.subscribeDuplicates(() => this.refresh()));
    this.refresh();
  }

  private readonly onKeyDown = (evt: KeyboardEvent): void => {
    if (evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      this.onOpenWorkbench();
    }
  };

  refresh(): void {
    const snapshot: QueueSnapshot = this.port.getQueueSnapshot();
    let runningCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    for (const task of snapshot.tasks) {
      if (task.state === "running") runningCount += 1;
      else if (task.state === "pending") pendingCount += 1;
      else if (task.state === "failed" || task.state === "interrupted") failedCount += 1;
    }
    const duplicateCount = this.port.getPendingDuplicates().length;
    const recoveryCount = this.port.getRecoveryOperations().length;

    const pausedStages = snapshot.pausedStages ?? [];
    const parts = ["CR"];
    if (runningCount > 0) parts.push(`${runningCount} 运行中`);
    if (pendingCount > 0) parts.push(`${pendingCount} 排队`);
    if (failedCount > 0) parts.push(`${failedCount} 失败`);
    if (duplicateCount > 0) parts.push(`${duplicateCount} 相似`);
    if (recoveryCount > 0) parts.push(`${recoveryCount} 待恢复`);
    if (snapshot.paused) parts.push("已暂停");
    else if (pausedStages.length > 0) parts.push("部分暂停");

    this.textEl.setText(parts.join(" · "));

    this.itemEl.classList.toggle("is-active", runningCount > 0);
    this.itemEl.classList.toggle("is-error", failedCount > 0);
    this.itemEl.classList.toggle("is-paused", snapshot.paused || pausedStages.length > 0);
    const pausedSuffix =
      !snapshot.paused && pausedStages.length > 0
        ? `（限流暂停：${pausedStages.map((s) => STAGE_LABELS[s] ?? s).join("、")}）`
        : "";
    this.itemEl.setAttribute(
      "title",
      parts.length === 1
        ? "Cognitive Razor 工作台（当前空闲）"
        : `Cognitive Razor：${parts.slice(1).join("，")}${pausedSuffix}`,
    );
  }

  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    this.itemEl.removeEventListener("click", this.onClick);
    this.itemEl.removeEventListener("keydown", this.onKeyDown);
  }
}
