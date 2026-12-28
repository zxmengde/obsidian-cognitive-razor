/**
 * 核查报告顶层问题解析与原子勾选更新。
 *
 * 兼容展开式（`## 事实核查报告`）与折叠式（`> [!info]- 事实核查报告`）报告块。
 * 写回前在 `Vault.process` 内重新解析并校验原行与标题，检测到并发修改即拒绝写入。
 */

import type { App, TFile } from "obsidian";
import type { Result, VerifyIssue } from "../shared/types";
import { err, ok, VERIFY_END, VERIFY_START } from "../shared/utils";

const ITEM_RE = /^((?:\d+[.)]|[-*+])[ \t]+)(?:\[([ xX])\][ \t]+)?(.*)$/;
const CLEAN_MARK = "本轮未发现需要修改的问题";

export interface ParsedVerifyReport {
  startLine: number;
  endLine: number;
  callout: boolean;
  verifiedAt?: string;
  clean: boolean;
  issues: VerifyIssue[];
}

function splitLines(content: string): string[] {
  return content.split(/\r\n|\n|\r/);
}

function findReportMarkers(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((line) => line.trim() === VERIFY_START);
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === VERIFY_END) return { start, end: i };
  }
  return null;
}

function unquote(line: string, callout: boolean): { text: string; prefix: number } {
  if (!callout) return { text: line, prefix: 0 };
  const match = /^>[ \t]?/.exec(line);
  return match ? { text: line.slice(match[0].length), prefix: match[0].length } : { text: line, prefix: 0 };
}

function plainTitle(text: string): string {
  return text.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
}

function extractQuotes(text: string): string[] {
  const quotes = new Set<string>();
  const patterns = [
    /“([^”\n]{2,200})”/g,
    /「([^」\n]{2,200})」/g,
    /『([^』\n]{2,200})』/g,
    /"([^"\n]{2,200})"/g,
    /`([^`\n]{2,200})`/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      quotes.add(match[1].trim());
    }
  }
  return [...quotes].filter((q) => q.length >= 2).sort((a, b) => b.length - a.length);
}

function locateInBody(
  lines: string[],
  startLine: number,
  endLine: number,
  issueText: string,
): { quote?: string; headingHint?: string; targetLine?: number } {
  const frontmatterEnd = lines[0] === "---"
    ? lines.findIndex((line, idx) => idx > 0 && line.trim() === "---")
    : -1;
  const isBodyLine = (idx: number) => idx > frontmatterEnd && (idx < startLine || idx > endLine);

  const quotes = extractQuotes(issueText);
  const firstQuote = quotes[0];
  for (const quote of quotes) {
    const matchedLine = lines.findIndex((line, idx) => isBodyLine(idx) && line.includes(quote));
    if (matchedLine >= 0) {
      return { quote, targetLine: matchedLine };
    }
  }

  let bestHeading: { line: number; text: string } | undefined;
  lines.forEach((line, idx) => {
    if (!isBodyLine(idx)) return;
    const heading = /^#{1,6}[ \t]+(.+?)[ \t#]*$/.exec(line)?.[1]?.trim();
    if (!heading || heading.length < 2 || !issueText.includes(heading)) return;
    if (!bestHeading || heading.length > bestHeading.text.length) {
      bestHeading = { line: idx, text: heading };
    }
  });

  if (bestHeading) {
    return {
      ...(firstQuote ? { quote: firstQuote } : {}),
      headingHint: bestHeading.text,
      targetLine: bestHeading.line,
    };
  }

  return firstQuote ? { quote: firstQuote } : {};
}

/**
 * 解析笔记中 `VERIFY_START..VERIFY_END` 区间内的顶层问题列表。
 * 若引用片段与小节标题均未命中正文，`targetLine` 回退到该条问题在报告中的行号。
 */
export function parseVerifyReport(content: string): ParsedVerifyReport | null {
  const lines = splitLines(content);
  const markers = findReportMarkers(lines);
  if (!markers) return null;

  const callout = /^>[ \t]?\[!/.test(lines[markers.start + 1] ?? "");
  const drafts: Array<{ line: number; title: string; rawBlock: string; checked: boolean }> = [];
  let current: { line: number; title: string; rawBlock: string; checked: boolean } | undefined;
  let fence: string | undefined;
  let verifiedAt: string | undefined;
  let clean = false;
  let inSourceList = false;

  for (let i = markers.start + 1; i < markers.end; i++) {
    const { text } = unquote(lines[i], callout);
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(text);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
        fence = undefined;
      }
      if (current) current.rawBlock += `\n${text}`;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      if (current) current.rawBlock += `\n${text}`;
      continue;
    }
    const timeMatch = /^>?[ \t]*核查时间[：:][ \t]*(.+)$/.exec(text);
    if (timeMatch) {
      verifiedAt = timeMatch[1].trim();
      current = undefined;
      continue;
    }
    if (text.includes(CLEAN_MARK)) clean = true;
    if (/^#{1,6}[ \t]/.test(text) || /^\[!/.test(text)) {
      current = undefined;
      // 已有报告末尾可能带来源清单，其条目不是待处理问题。
      inSourceList = /^#{1,6}[ \t]+参考来源[ \t]*$/.test(text);
      continue;
    }
    if (inSourceList) continue;
    const itemMatch = ITEM_RE.exec(text);
    if (itemMatch) {
      current = {
        line: i,
        title: plainTitle(itemMatch[3]),
        rawBlock: itemMatch[3],
        checked: itemMatch[2] === "x" || itemMatch[2] === "X",
      };
      drafts.push(current);
      continue;
    }
    if (current && text.trim()) {
      current.rawBlock += `\n${text.trim()}`;
    } else if (current && !text.trim()) {
      const nextText = unquote(lines[i + 1] ?? "", callout).text;
      if (!/^[ \t]+\S/.test(nextText)) current = undefined;
    }
  }

  const issues: VerifyIssue[] = drafts.map((draft, idx) => {
    const located = locateInBody(lines, markers.start, markers.end, draft.rawBlock);
    return {
      index: idx + 1,
      line: draft.line,
      title: draft.title,
      checked: draft.checked,
      ...(located.quote ? { quote: located.quote } : {}),
      ...(located.headingHint ? { headingHint: located.headingHint } : {}),
      targetLine: located.targetLine ?? draft.line,
      rawBlock: draft.rawBlock,
    };
  });

  return {
    startLine: markers.start,
    endLine: markers.end,
    callout,
    verifiedAt,
    clean: clean && issues.length === 0,
    issues,
  };
}

/** 快捷提取核查报告中的问题列表（无报告块时返回空数组）。 */
export function parseVerifyIssues(content: string): VerifyIssue[] {
  return parseVerifyReport(content)?.issues ?? [];
}

/**
 * 在纯文本中切换指定问题的复选框状态（`issueIndex` 从 1 开始）。
 * 若提供了 `expected`，则会校验原行号与标题未漂移；不一致则返回 `null`。
 */
export function setIssueCheckedInText(
  content: string,
  issueIndex: number,
  checked: boolean,
  expected?: { line: number; title: string },
): string | null {
  const report = parseVerifyReport(content);
  if (!report) return null;
  const target = report.issues.find((item) => item.index === issueIndex);
  if (!target) return null;
  if (expected && (target.line !== expected.line || target.title !== expected.title)) {
    return null;
  }

  const parts = content.split(/(\r\n|\n|\r)/);
  const lineSlot = target.line * 2;
  const original = parts[lineSlot];
  if (original === undefined) return null;

  const { text, prefix } = unquote(original, report.callout);
  const itemMatch = ITEM_RE.exec(text);
  if (!itemMatch) return null;

  parts[lineSlot] = `${original.slice(0, prefix)}${itemMatch[1]}[${checked ? "x" : " "}] ${itemMatch[3]}`;
  return parts.join("");
}

/**
 * 在 `Vault.process` 原子回调内重新解析并切换复选框状态；
 * 若行号或标题发生并发偏移，则安全拒绝修改并返回 `E321_MERGE_CONTENT_CHANGED`。
 */
export async function toggleIssueChecked(
  app: App,
  file: TFile,
  issueIndex: number,
  checked: boolean,
  expected?: { line: number; title: string },
): Promise<Result<void>> {
  let snapshot = expected;
  if (!snapshot) {
    try {
      const current = await app.vault.read(file);
      const issue = parseVerifyIssues(current).find((item) => item.index === issueIndex);
      if (!issue) return err("E311_NOT_FOUND", `未找到核查问题 #${issueIndex}`);
      snapshot = { line: issue.line, title: issue.title };
    } catch (cause) {
      return err("E303_STORAGE_ERROR", `读取笔记失败: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  let updated = false;
  try {
    await app.vault.process(file, (current) => {
      const next = setIssueCheckedInText(current, issueIndex, checked, snapshot);
      if (next === null) return current;
      updated = true;
      return next;
    });
  } catch (cause) {
    return err("E303_STORAGE_ERROR", `更新核查问题状态失败: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  if (!updated) {
    return err("E321_MERGE_CONTENT_CHANGED", "核查报告已被其他操作修改，已放弃勾选以避免误改");
  }
  return ok(undefined);
}
