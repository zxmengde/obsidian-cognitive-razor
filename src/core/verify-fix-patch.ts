/**
 * 核查修复补丁的纯逻辑锚定、冲突校验与原子应用。
 *
 * 补丁永远只作用于去掉 frontmatter 与核查报告块后的正文区间，
 * 绝不触碰 frontmatter、核查报告正文或未选中的段落。
 */

import { repairLatexText } from "./latex-repair";
import { setIssueResolved, type VerificationIssue } from "./verification-issues";
import { VERIFY_END, VERIFY_START } from "./verification-report";

export type VerifyFixAction = "replace" | "delete" | "manual_only";

export type VerifyFixPatchStatus =
  | "ready"
  | "manual_only"
  | "not_found"
  | "ambiguous"
  | "overlap";

export interface RawVerifyFixPatch {
  issueIndex: number;
  action: VerifyFixAction;
  target: string;
  replacement: string;
  reason: string;
}

export interface VerifyFixPatchItem {
  id: string;
  issueIndex: number;
  issueLine: number;
  issueTitle: string;
  action: VerifyFixAction;
  target: string;
  replacement: string;
  reason: string;
  status: VerifyFixPatchStatus;
  /** 在 editableBody 中的起止字符偏移（仅 status === "ready" 有效）。 */
  startOffset?: number;
  endOffset?: number;
  /** 命中的全文 1-based 行号（仅用于预览展示）。 */
  lineNumber?: number;
}

export interface EditableNoteParts {
  frontmatterPrefix: string;
  editableBody: string;
  verifyReportSuffix: string;
  /** editableBody 起始位置在全文中的 0-based 行偏移。 */
  bodyStartLineOffset: number;
}

export type VerifyFixApplyOutcome =
  | {
      ok: true;
      content: string;
      appliedCount: number;
      resolvedIssueLines: number[];
    }
  | {
      ok: false;
      conflict: true;
    };

/** 统计 [0, end) 内的换行数；\r\n 算一次。逐字符计数，长正文不产生匹配数组或切片。 */
function countNewlines(text: string, end = text.length): number {
  let count = 0;
  for (let index = 0; index < end; index++) {
    const code = text.charCodeAt(index);
    if (code === 10 || (code === 13 && (index + 1 >= end || text.charCodeAt(index + 1) !== 10))) count++;
  }
  return count;
}

/**
 * 将笔记全文无损拆分为 frontmatter 前缀、可编辑正文、核查报告块后缀三段，
 * 保证 frontmatterPrefix + editableBody + verifyReportSuffix === content。
 */
export function extractEditableBody(content: string): EditableNoteParts {
  let bodyStart = 0;
  const fmMatch = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content);
  if (fmMatch) {
    bodyStart = fmMatch[0].length;
  }

  let bodyEnd = content.length;
  const reportStart = content.indexOf(VERIFY_START, bodyStart);
  if (reportStart >= 0) {
    const reportEnd = content.indexOf(VERIFY_END, reportStart + VERIFY_START.length);
    if (reportEnd >= 0) {
      // 保留核查报告块之前的空行在后缀中，防止正文尾部替换破坏分隔。
      let cut = reportStart;
      while (cut > bodyStart && (content[cut - 1] === "\n" || content[cut - 1] === "\r")) {
        cut--;
      }
      bodyEnd = cut;
    }
  }

  const frontmatterPrefix = content.slice(0, bodyStart);
  const editableBody = content.slice(bodyStart, bodyEnd);
  const verifyReportSuffix = content.slice(bodyEnd);
  return {
    frontmatterPrefix,
    editableBody,
    verifyReportSuffix,
    bodyStartLineOffset: countNewlines(frontmatterPrefix),
  };
}

/**
 * 在 editableBody 中精确查找 target 的全部出现位置。
 * 若原文使用 CRLF 而模型返回 LF，按原文换行风格再精确尝试一次（不做模糊猜测）。
 */
function findExactOccurrences(body: string, target: string): { offsets: number[]; matchedLength: number } {
  if (!target) return { offsets: [], matchedLength: 0 };

  const scan = (needle: string): number[] => {
    const found: number[] = [];
    let from = 0;
    while (from <= body.length - needle.length) {
      const idx = body.indexOf(needle, from);
      if (idx < 0) break;
      found.push(idx);
      from = idx + Math.max(1, needle.length);
    }
    return found;
  };

  const direct = scan(target);
  if (direct.length > 0) return { offsets: direct, matchedLength: target.length };

  if (body.includes("\r\n") && !target.includes("\r\n") && target.includes("\n")) {
    const crlfTarget = target.replace(/\n/g, "\r\n");
    const crlfMatches = scan(crlfTarget);
    if (crlfMatches.length > 0) return { offsets: crlfMatches, matchedLength: crlfTarget.length };
  }

  return { offsets: [], matchedLength: 0 };
}

/**
 * 校验模型返回的补丁并在当前正文中精确锚定；标记缺失、歧义、重叠与仅手工项，
 * 并为模型遗漏的核查问题补齐占位提示，保证界面清单完整。
 */
export function validateAndAnchorPatches(
  content: string,
  issues: VerificationIssue[],
  rawPatches: RawVerifyFixPatch[],
): VerifyFixPatchItem[] {
  const parts = extractEditableBody(content);
  const body = parts.editableBody;
  const occupiedRanges: Array<{ start: number; end: number }> = [];
  const results: VerifyFixPatchItem[] = [];
  const coveredIssueIndices = new Set<number>();

  rawPatches.forEach((raw, idx) => {
    const issue = issues[raw.issueIndex - 1];
    if (!issue) return;
    coveredIssueIndices.add(raw.issueIndex);

    // 预览即写入：替换文本在这里定稿，应用时不再改动。空替换等同删除。
    const replacement = raw.action === "delete" ? "" : repairLatexText(raw.replacement).text;
    const base: Omit<VerifyFixPatchItem, "status"> = {
      id: `patch-${raw.issueIndex}-${idx}`,
      issueIndex: raw.issueIndex,
      issueLine: issue.line,
      issueTitle: issue.title,
      action: raw.action === "replace" && !replacement ? "delete" : raw.action,
      target: raw.target,
      replacement,
      reason: raw.reason.trim(),
    };

    // 原样返回的补丁不改变正文，不能据此把问题标为已处理。
    if (raw.action === "manual_only" || (raw.target && raw.target === replacement)) {
      results.push({ ...base, status: "manual_only" });
      return;
    }

    const { offsets, matchedLength } = findExactOccurrences(body, raw.target);
    if (offsets.length === 0) {
      results.push({ ...base, status: "not_found" });
      return;
    }
    if (offsets.length > 1) {
      results.push({ ...base, status: "ambiguous" });
      return;
    }

    const startOffset = offsets[0];
    const endOffset = startOffset + matchedLength;
    const overlaps = occupiedRanges.some((range) => startOffset < range.end && endOffset > range.start);
    if (overlaps) {
      results.push({ ...base, status: "overlap" });
      return;
    }

    occupiedRanges.push({ start: startOffset, end: endOffset });
    const lineNumber = parts.bodyStartLineOffset + countNewlines(body, startOffset) + 1;
    results.push({
      ...base,
      status: "ready",
      startOffset,
      endOffset,
      lineNumber,
    });
  });

  // 为模型未返回的核查条目补齐 manual_only，避免在界面上静默消失。
  issues.forEach((issue, idx) => {
    const issueIndex = idx + 1;
    if (coveredIssueIndices.has(issueIndex)) return;
    results.push({
      id: `patch-${issueIndex}-omitted`,
      issueIndex,
      issueLine: issue.line,
      issueTitle: issue.title,
      action: "manual_only",
      target: "",
      replacement: "",
      reason: "模型没有给出修改建议，请手工处理或重新生成。",
      status: "manual_only",
    });
  });

  return results;
}

/** 整段删除后，接缝处最多保留一个空行；只收缩后侧，不影响更靠前补丁的偏移，也不动正文其他空行。 */
function trimLeadingBreaks(before: string, after: string): string {
  const leading = /^(?:\r?\n)+/.exec(after)?.[0] ?? "";
  const trailing = /(?:\r?\n){1,2}$/.exec(before)?.[0] ?? "";
  const excess = countNewlines(leading) + countNewlines(trailing) - 2;
  if (!trailing || excess <= 0) return after;
  const kept = leading.match(/\r?\n/g)?.slice(excess).join("") ?? "";
  return `${kept}${after.slice(leading.length)}`;
}

/**
 * 原子应用用户勾选的补丁。
 * - 先严格校验全文快照，防止并发编辑被覆盖；
 * - 倒序替换正文，零偏移漂移；
 * - 仅对关联补丁全部成功应用的核查条目自动在报告里打上 [x]。
 */
export function applyVerifiedPatches(
  currentContent: string,
  expectedSnapshot: string,
  allPatches: VerifyFixPatchItem[],
  selectedPatchIds: string[],
  issues: VerificationIssue[],
): VerifyFixApplyOutcome {
  if (currentContent !== expectedSnapshot) {
    return { ok: false, conflict: true };
  }

  const selectedSet = new Set(selectedPatchIds);
  const applicable = allPatches
    .filter(
      (patch): patch is VerifyFixPatchItem & { startOffset: number; endOffset: number } =>
        selectedSet.has(patch.id)
        && patch.status === "ready"
        && patch.startOffset !== undefined
        && patch.endOffset !== undefined,
    )
    .sort((a, b) => b.startOffset - a.startOffset);

  if (applicable.length === 0) {
    return { ok: true, content: currentContent, appliedCount: 0, resolvedIssueLines: [] };
  }

  const parts = extractEditableBody(currentContent);
  const useCrlf = currentContent.includes("\r\n");
  let nextBody = parts.editableBody;

  for (const patch of applicable) {
    let replacement = patch.replacement;
    if (useCrlf && replacement.includes("\n") && !replacement.includes("\r\n")) {
      replacement = replacement.replace(/\n/g, "\r\n");
    }
    const before = nextBody.slice(0, patch.startOffset);
    const after = nextBody.slice(patch.endOffset);
    nextBody = `${before}${replacement}${replacement ? after : trimLeadingBreaks(before, after)}`;
  }

  const lineDelta = countNewlines(nextBody) - countNewlines(parts.editableBody);
  let nextContent = `${parts.frontmatterPrefix}${nextBody}${parts.verifyReportSuffix}`;

  // 仅当某条核查问题关联的全部补丁均为 ready 且都已被选中应用时，自动标记 [x]。
  const appliedIds = new Set(applicable.map((p) => p.id));
  const patchesByIssue = new Map<number, VerifyFixPatchItem[]>();
  for (const patch of allPatches) {
    const group = patchesByIssue.get(patch.issueIndex) ?? [];
    group.push(patch);
    patchesByIssue.set(patch.issueIndex, group);
  }

  const resolvedIssueLines: number[] = [];
  issues.forEach((issue, idx) => {
    const group = patchesByIssue.get(idx + 1) ?? [];
    if (group.length === 0) return;
    const allApplied = group.every((p) => p.status === "ready" && appliedIds.has(p.id));
    if (!allApplied) return;
    const shiftedLine = issue.line + lineDelta;
    const marked = setIssueResolved(nextContent, { line: shiftedLine, title: issue.title }, true);
    if (marked !== null) {
      nextContent = marked;
      resolvedIssueLines.push(shiftedLine);
    }
  });

  return {
    ok: true,
    content: nextContent,
    appliedCount: applicable.length,
    resolvedIssueLines,
  };
}
