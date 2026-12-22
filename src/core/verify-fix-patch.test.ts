import { describe, expect, it } from "vitest";
import { readVerificationReport } from "./verification-issues";
import { VERIFY_END, VERIFY_START } from "./verification-report";
import {
  applyVerifiedPatches,
  extractEditableBody,
  validateAndAnchorPatches,
  type RawVerifyFixPatch,
} from "./verify-fix-patch";

const SAMPLE_NOTE = [
  "---",
  "cruid: \"test-1\"",
  "type: domain",
  "name: \"物理学 (Physics)\"",
  "status: evergreen",
  "---",
  "",
  "# 物理学 (Physics)",
  "",
  "## 历史发展",
  "不对易的可观测量不能同时具有任意精确的确定值。",
  "",
  "## 整体理解",
  "国际单位制自2019年起以固定基本常数的数值来定义基本单位。",
  "重复句用于歧义测试。",
  "重复句用于歧义测试。",
  "",
  VERIFY_START,
  "## 事实核查报告",
  "",
  "### 需要修改或核实的问题",
  "",
  "1. **表述过强：不对易可观测量**",
  "   - 最小修正：改为一般不能同时具有确定值。",
  "2. **术语偏差：2019 SI 定义常数**",
  "   - 最小修正：改为七个定义常数。",
  "3. **分类取舍：医学物理学分组**",
  "   - 最小修正：按需移出。",
  "",
  "> 核查时间: 2026-12-22 05:59:14",
  VERIFY_END,
].join("\n");

describe("verify-fix-patch", () => {
  it("extracts frontmatter, editable body, and verify report suffix cleanly", () => {
    const parts = extractEditableBody(SAMPLE_NOTE);
    expect(parts.frontmatterPrefix).toContain("cruid: \"test-1\"");
    expect(parts.editableBody).toContain("# 物理学 (Physics)");
    expect(parts.editableBody).not.toContain("cruid:");
    expect(parts.editableBody).not.toContain(VERIFY_START);
    expect(parts.verifyReportSuffix).toContain(VERIFY_START);
    expect(parts.verifyReportSuffix).toContain(VERIFY_END);
    expect(parts.frontmatterPrefix + parts.editableBody + parts.verifyReportSuffix).toBe(SAMPLE_NOTE);
  });

  it("anchors unique matches, flags ambiguous/not_found/overlap/manual_only, and preserves frontmatter/report isolation", () => {
    const report = readVerificationReport(SAMPLE_NOTE)!;
    const issues = report.issues;
    const rawPatches: RawVerifyFixPatch[] = [
      {
        issueIndex: 1,
        action: "replace",
        target: "不对易的可观测量不能同时具有任意精确的确定值。",
        replacement: "不对易的可观测量一般不能同时具有任意精确的确定值。",
        reason: "补充一般性限定",
      },
      {
        issueIndex: 1,
        action: "replace",
        target: "不能同时具有任意精确",
        replacement: "一般不能同时具有",
        reason: "重叠测试",
      },
      {
        issueIndex: 2,
        action: "replace",
        target: "重复句用于歧义测试。",
        replacement: "已改写。",
        reason: "歧义目标测试",
      },
      {
        issueIndex: 2,
        action: "replace",
        target: "cruid: \"test-1\"",
        replacement: "cruid: \"hacked\"",
        reason: "frontmatter 不应命中",
      },
      {
        issueIndex: 3,
        action: "manual_only",
        target: "",
        replacement: "",
        reason: "分类归属属主观取舍",
      },
    ];

    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, issues, rawPatches);
    expect(anchored).toHaveLength(5);
    expect(anchored[0]).toMatchObject({ issueIndex: 1, status: "ready", lineNumber: 11 });
    expect(anchored[1]).toMatchObject({ issueIndex: 1, status: "overlap" });
    expect(anchored[2]).toMatchObject({ issueIndex: 2, status: "ambiguous" });
    expect(anchored[3]).toMatchObject({ issueIndex: 2, status: "not_found" });
    expect(anchored[4]).toMatchObject({ issueIndex: 3, status: "manual_only" });
  });

  it("adds a manual_only placeholder when the model omits an input issue", () => {
    const report = readVerificationReport(SAMPLE_NOTE)!;
    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, report.issues, [
      {
        issueIndex: 1,
        action: "replace",
        target: "不对易的可观测量不能同时具有任意精确的确定值。",
        replacement: "不对易的可观测量一般不能同时具有任意精确的确定值。",
        reason: "补充限定",
      },
    ]);
    expect(anchored.map((p) => [p.issueIndex, p.status])).toEqual([
      [1, "ready"],
      [2, "manual_only"],
      [3, "manual_only"],
    ]);
  });

  it("applies selected patches from back to front, repairs LaTeX, marks only fully fixed issues [x], and refuses stale snapshots", () => {
    const report = readVerificationReport(SAMPLE_NOTE)!;
    const issues = report.issues;
    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, issues, [
      {
        issueIndex: 1,
        action: "replace",
        target: "不对易的可观测量不能同时具有任意精确的确定值。",
        replacement: "不对易的可观测量（如 \\([\\hat{A},\\hat{B}]\\neq 0\\)）一般不能同时具有精确确定值。",
        reason: "补充限定",
      },
      {
        issueIndex: 2,
        action: "replace",
        target: "国际单位制自2019年起以固定基本常数的数值来定义基本单位。",
        replacement: "国际单位制自2019年起全面以固定七个定义常数的数值来定义全部基本单位。",
        reason: "修正定义常数表述",
      },
      {
        issueIndex: 3,
        action: "manual_only",
        target: "",
        replacement: "",
        reason: "需手工决定分组",
      },
    ]);

    // Stale snapshot conflict check
    const conflict = applyVerifiedPatches(SAMPLE_NOTE + "\n用户新编辑", SAMPLE_NOTE, anchored, [anchored[0].id], issues);
    expect(conflict).toEqual({ ok: false, conflict: true });

    // Apply only issue 1 (leave issue 2 unselected, issue 3 manual_only)
    const partial = applyVerifiedPatches(SAMPLE_NOTE, SAMPLE_NOTE, anchored, [anchored[0].id], issues);
    expect(partial.ok).toBe(true);
    if (!partial.ok) return;
    expect(partial.appliedCount).toBe(1);
    expect(partial.resolvedIssueLines).toEqual([issues[0].line]);
    expect(partial.content).toContain("不对易的可观测量（如 $[\\hat{A},\\hat{B}]\\neq 0$）一般不能同时具有精确确定值。");
    expect(partial.content).toContain("国际单位制自2019年起以固定基本常数的数值来定义基本单位。");
    const updatedReport = readVerificationReport(partial.content)!;
    expect(updatedReport.issues.map((i) => i.resolved)).toEqual([true, false, false]);

    // Apply both issue 1 and issue 2
    const both = applyVerifiedPatches(SAMPLE_NOTE, SAMPLE_NOTE, anchored, [anchored[0].id, anchored[1].id], issues);
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.appliedCount).toBe(2);
    expect(both.resolvedIssueLines).toEqual([issues[0].line, issues[1].line]);
    const bothReport = readVerificationReport(both.content)!;
    expect(bothReport.issues.map((i) => i.resolved)).toEqual([true, true, false]);
  });

  it("supports deleting text cleanly without leaving excessive blank lines", () => {
    const report = readVerificationReport(SAMPLE_NOTE)!;
    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, report.issues, [
      {
        issueIndex: 1,
        action: "delete",
        target: "不对易的可观测量不能同时具有任意精确的确定值。",
        replacement: "",
        reason: "删除错误断言",
      },
    ]);
    const res = applyVerifiedPatches(SAMPLE_NOTE, SAMPLE_NOTE, anchored, [anchored[0].id], report.issues);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("不对易的可观测量不能同时具有任意精确的确定值。");
    expect(res.content).not.toMatch(/\n{3,}/);
  });

  it("leaves blank lines outside the deleted seam untouched", () => {
    const note = "甲\n\n\n\n```\na\n\n\n\nb\n```\n\n删我\n\n乙";
    const issues = [{ line: -1, title: "删除", text: "删除", resolved: false }];
    const anchored = validateAndAnchorPatches(note, issues, [
      { issueIndex: 1, action: "replace", target: "删我", replacement: "", reason: "" },
    ]);
    expect(anchored[0]).toMatchObject({ status: "ready", action: "delete" });
    expect(applyVerifiedPatches(note, note, anchored, [anchored[0].id], [])).toMatchObject({
      ok: true, content: "甲\n\n\n\n```\na\n\n\n\nb\n```\n\n乙",
    });
  });

  it("does not treat an unchanged replacement as a fix", () => {
    const issues = readVerificationReport(SAMPLE_NOTE)!.issues;
    const target = "国际单位制自2019年起以固定基本常数的数值来定义基本单位。";
    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, issues, [
      { issueIndex: 1, action: "replace", target, replacement: target, reason: "无需修改" },
    ]);
    expect(anchored[0].status).toBe("manual_only");
  });

  it("shifts report issue line numbers accurately when a patch adds or removes lines", () => {
    const report = readVerificationReport(SAMPLE_NOTE)!;
    const anchored = validateAndAnchorPatches(SAMPLE_NOTE, report.issues, [
      {
        issueIndex: 1,
        action: "replace",
        target: "不对易的可观测量不能同时具有任意精确的确定值。",
        replacement: "不对易的可观测量一般不能同时具有确定值。\n\n补充一行说明。",
        reason: "多行替换测试行号偏移",
      },
    ]);
    const res = applyVerifiedPatches(SAMPLE_NOTE, SAMPLE_NOTE, anchored, [anchored[0].id], report.issues);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.resolvedIssueLines).toEqual([report.issues[0].line + 2]);
    const updatedReport = readVerificationReport(res.content)!;
    expect(updatedReport.issues[0].resolved).toBe(true);
    expect(updatedReport.issues[1].resolved).toBe(false);
  });
});
