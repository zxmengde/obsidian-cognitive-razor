/**
 * 局部补丁精确锚定、预览与原子应用（同时服务核查修复与按指令修订）。
 *
 * 补丁只作用于 frontmatter 与核查报告块之外的正文区间；
 * 预览输出与 `Vault.process` 实际写入结果严格逐字节一致。
 */

import type { App, TFile } from "obsidian";
import type { PatchPreviewItem, Result, VerifyFixPatch } from "../shared/types";
import { err, ok, VERIFY_END, VERIFY_START } from "../shared/utils";
import { markdownCodeMask, repairLatexText } from "./renderer";
import { parseVerifyIssues, setIssueCheckedInText } from "./verify-issues";

export interface EditableNoteParts {
  frontmatterPrefix: string;
  editableBody: string;
  verifyReportSuffix: string;
  bodyStartLineOffset: number;
}

export interface PatchApplyResult {
  content: string;
  appliedCount: number;
  resolvedIssueIndices: number[];
}

function countNewlines(text: string, end = text.length): number {
  let count = 0;
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || (code === 13 && (i + 1 >= end || text.charCodeAt(i + 1) !== 10))) {
      count++;
    }
  }
  return count;
}

/**
 * 无损拆分笔记全文为 frontmatter 前缀、可编辑正文、核查报告后缀三段，
 * 保证 `frontmatterPrefix + editableBody + verifyReportSuffix === raw`。
 */
export function extractEditableParts(raw: string): EditableNoteParts {
  let bodyStart = 0;
  const fmMatch = /^---\r?\n(?:[^\n]*\n)*?[ \t]*---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (fmMatch) bodyStart = fmMatch[0].length;

  let bodyEnd = raw.length;
  const reportStart = raw.indexOf(VERIFY_START, bodyStart);
  if (reportStart >= 0) {
    const reportEnd = raw.indexOf(VERIFY_END, reportStart + VERIFY_START.length);
    if (reportEnd >= 0) {
      let cut = reportStart;
      while (cut > bodyStart && (raw[cut - 1] === "\n" || raw[cut - 1] === "\r")) {
        cut--;
      }
      bodyEnd = cut;
    }
  }

  const frontmatterPrefix = raw.slice(0, bodyStart);
  return {
    frontmatterPrefix,
    editableBody: raw.slice(bodyStart, bodyEnd),
    verifyReportSuffix: raw.slice(bodyEnd),
    bodyStartLineOffset: countNewlines(frontmatterPrefix),
  };
}

function findExactOccurrences(body: string, target: string): { offsets: number[]; matchedLength: number } {
  if (!target) return { offsets: [], matchedLength: 0 };

  const scan = (needle: string): number[] => {
    const found: number[] = [];
    let from = 0;
    while (from <= body.length - needle.length) {
      const idx = body.indexOf(needle, from);
      if (idx < 0) break;
      found.push(idx);
      // 相邻匹配可以共享字符，跳过整个片段会误判为唯一匹配。
      from = idx + 1;
    }
    return found;
  };

  const direct = scan(target);
  if (direct.length > 0) return { offsets: direct, matchedLength: target.length };

  if (body.includes("\r\n") && !target.includes("\r\n") && target.includes("\n")) {
    const crlf = target.replace(/\n/g, "\r\n");
    const crlfMatches = scan(crlf);
    if (crlfMatches.length > 0) return { offsets: crlfMatches, matchedLength: crlf.length };
  }

  return { offsets: [], matchedLength: 0 };
}

/**
 * 在可编辑正文内逐字唯一定位每条补丁。
 * 无匹配、多处匹配、无变化、区间重叠均标记 `applicable: false` 并给出清晰中文原因。
 */
export function locatePatches(raw: string, patches: readonly VerifyFixPatch[]): PatchPreviewItem[] {
  const { editableBody } = extractEditableParts(raw);
  const occupied: Array<{ start: number; end: number }> = [];

  return patches.map((rawPatch) => {
    const replacement = rawPatch.replacement ? repairLatexText(rawPatch.replacement).text : "";
    const patch: VerifyFixPatch = {
      ...rawPatch,
      replacement,
      reason: rawPatch.reason.trim(),
    };

    if (!patch.original) {
      return {
        patch,
        applicable: false,
        skipReason: "原文片段为空，需手工处理",
        selected: false,
      };
    }

    if (patch.replacement === patch.original) {
      return {
        patch,
        applicable: false,
        skipReason: "替换内容与原文相同，无需修改",
        selected: false,
      };
    }

    const { offsets, matchedLength } = findExactOccurrences(editableBody, patch.original);
    if (offsets.length === 0) {
      return {
        patch,
        applicable: false,
        skipReason: "正文中未找到逐字匹配的原文片段",
        selected: false,
      };
    }

    if (offsets.length > 1) {
      return {
        patch,
        applicable: false,
        skipReason: `原文片段在正文中出现 ${offsets.length} 处，无法唯一定位`,
        selected: false,
      };
    }

    const startOffset = offsets[0];
    const endOffset = startOffset + matchedLength;
    const overlaps = occupied.some((range) => startOffset < range.end && endOffset > range.start);
    if (overlaps) {
      return {
        patch,
        applicable: false,
        skipReason: "与前序补丁的修改范围重叠",
        selected: false,
      };
    }

    occupied.push({ start: startOffset, end: endOffset });
    return {
      patch,
      applicable: true,
      startOffset,
      endOffset,
      selected: true,
    };
  });
}

/** 仅在整段删除的接缝处折叠多余空行；绝不动代码块内或无关段落的空行。 */
function collapseDeletionSeam(before: string, after: string): string {
  // 若接缝处于未闭合围栏代码块内，保留原始空行
  if (before.length > 0) {
    const mask = markdownCodeMask(`${before}${after}`);
    if (mask[before.length - 1] === 1 && (after.length === 0 || mask[before.length] === 1)) {
      return after;
    }
  }
  const leading = /^(?:\r?\n)+/.exec(after)?.[0] ?? "";
  if (!leading) return after;
  if (!before) {
    return after.slice(leading.length);
  }
  const trailing = /(?:\r?\n){1,2}$/.exec(before)?.[0] ?? "";
  if (!trailing) return after;
  const excess = countNewlines(leading) + countNewlines(trailing) - 2;
  if (excess <= 0) return after;
  const kept = leading.match(/\r?\n/g)?.slice(excess).join("") ?? "";
  return `${kept}${after.slice(leading.length)}`;
}

function applyPatchesInternal(
  raw: string,
  items: readonly PatchPreviewItem[],
  markVerifyIssueIndices?: readonly number[],
): PatchApplyResult {
  const selected = items
    .filter(
      (item): item is PatchPreviewItem & { startOffset: number; endOffset: number } =>
        item.applicable
        && item.selected
        && item.startOffset !== undefined
        && item.endOffset !== undefined,
    )
    .sort((a, b) => b.startOffset - a.startOffset);

  if (selected.length === 0) {
    return { content: raw, appliedCount: 0, resolvedIssueIndices: [] };
  }

  const parts = extractEditableParts(raw);
  const useCrlf = raw.includes("\r\n");
  let nextBody = parts.editableBody;

  for (const item of selected) {
    let replacement = item.patch.replacement;
    if (useCrlf && replacement.includes("\n") && !replacement.includes("\r\n")) {
      replacement = replacement.replace(/\n/g, "\r\n");
    }
    const before = nextBody.slice(0, item.startOffset);
    const after = nextBody.slice(item.endOffset);
    nextBody = `${before}${replacement}${replacement ? after : collapseDeletionSeam(before, after)}`;
  }

  const lineDelta = countNewlines(nextBody) - countNewlines(parts.editableBody);
  let nextContent = `${parts.frontmatterPrefix}${nextBody}${parts.verifyReportSuffix}`;

  const resolvedIssueIndices: number[] = [];
  if (markVerifyIssueIndices && markVerifyIssueIndices.length > 0) {
    const originalIssues = parseVerifyIssues(raw);
    const targets = new Set(markVerifyIssueIndices);
    for (const issue of originalIssues) {
      if (!targets.has(issue.index)) continue;
      const shiftedLine = issue.line + lineDelta;
      const marked = setIssueCheckedInText(nextContent, issue.index, true, {
        line: shiftedLine,
        title: issue.title,
      });
      if (marked !== null) {
        nextContent = marked;
        resolvedIssueIndices.push(issue.index);
      }
    }
  }

  return {
    content: nextContent,
    appliedCount: selected.length,
    resolvedIssueIndices,
  };
}

/** 预览应用选中补丁后的完整文本（与原子写入结果逐字节一致）。 */
export function previewPatchedContent(
  raw: string,
  items: readonly PatchPreviewItem[],
  markVerifyIssueIndices?: readonly number[],
): string {
  return applyPatchesInternal(raw, items, markVerifyIssueIndices).content;
}

/**
 * 在 `Vault.process` 内严格校验全文快照后原子应用补丁；
 * 若文件已被外部修改，放弃写入并返回 `E321_MERGE_CONTENT_CHANGED`。
 */
export async function applyPatchesAtomically(
  app: App,
  file: TFile,
  expectedRaw: string,
  items: readonly PatchPreviewItem[],
  markVerifyIssueIndices?: readonly number[],
): Promise<Result<PatchApplyResult>> {
  let conflict = false;
  let outcome: PatchApplyResult = { content: expectedRaw, appliedCount: 0, resolvedIssueIndices: [] };

  try {
    await app.vault.process(file, (current) => {
      if (current !== expectedRaw) {
        conflict = true;
        return current;
      }
      outcome = applyPatchesInternal(current, items, markVerifyIssueIndices);
      return outcome.content;
    });
  } catch (cause) {
    return err("E303_STORAGE_ERROR", `写入补丁失败: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  if (conflict) {
    return err("E321_MERGE_CONTENT_CHANGED", "笔记内容已在外部变更，已放弃应用补丁");
  }
  return ok(outcome);
}
