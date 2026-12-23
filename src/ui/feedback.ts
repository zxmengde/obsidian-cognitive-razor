/**
 * 统一反馈服务：业务代码不直接 new Notice(...)，错误消息先经过安全投影。
 */

import { Notice } from "obsidian";
import { toSafeErrorFeedback } from "./error-feedback";
import type { UiFeedback } from "./error-feedback";

/** 各级别的 Notice 持续时间（毫秒） */
const DURATION = { success: 3000, warning: 5000, error: 6000 } as const;

/** 同级同消息在此窗口内不重复弹出（毫秒） */
const DEDUPE_WINDOW_MS = 2000;

let lastNotice: { level: keyof typeof DURATION; message: string; timestamp: number } | null = null;

function notify(level: keyof typeof DURATION, message: string): void {
    const now = Date.now();
    if (lastNotice?.level === level && lastNotice.message === message && now - lastNotice.timestamp < DEDUPE_WINDOW_MS) return;
    lastNotice = { level, message, timestamp: now };
    new Notice(message, DURATION[level]);
}

export function showSuccess(message: string): void {
    notify("success", message);
}

export function showWarning(message: string): void {
    notify("warning", message);
}

/** 字符串原样显示；其他错误经安全投影，无法识别时用 fallback。 */
export function showError(error: unknown, fallback: string): void {
    notify("error", typeof error === "string" ? error : toSafeErrorFeedback(error, fallback).message);
}

/** Already-projected action feedback, with the submitted note identity retained across navigation. */
export function showActionFeedback(feedback: UiFeedback, sourcePath?: string): void {
    const message = `${sourcePath ? `${sourcePath}：` : ""}${feedback.message}${feedback.details ? `\n${feedback.details}` : ""}`;
    notify(feedback.level === "info" ? "warning" : feedback.level, message);
}

export function showActionError(error: unknown, fallback: string, sourcePath?: string): void {
    showActionFeedback(toSafeErrorFeedback(error, fallback), sourcePath);
}
