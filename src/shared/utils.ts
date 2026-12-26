/**
 * Cognitive Razor v2 纯函数工具集
 */

import { createHash, randomUUID } from "node:crypto";
import type { ConceptName, Err, ErrorCode, Ok, PatchPreviewItem, PluginSettings } from "./types";

// ============================================================================
// Result 构造
// ============================================================================

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err(code: ErrorCode, message: string, details?: unknown): Err {
  return details === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, details } };
}

// ============================================================================
// 时间、UUID 与哈希
// ============================================================================

export function formatCRTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function generateUuid(): string {
  return randomUUID();
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

// ============================================================================
// 字符串、名称与链接规范化
// ============================================================================

export function uniqueStrings(items: readonly string[] | undefined): string[] {
  if (!items) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function formatConceptName(name: ConceptName): string {
  const zh = name.chinese.trim();
  const en = name.english.trim();
  if (zh && en) return `${zh} (${en})`;
  return zh || en;
}

export function parseConceptName(raw: string): ConceptName {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.+?)\s*[（(]([^()（）]+)[)）]\s*$/);
  if (match) {
    return { chinese: match[1].trim(), english: match[2].trim() };
  }
  if (/^[A-Za-z0-9\s\-_./:+]+$/.test(trimmed)) {
    return { chinese: "", english: trimmed };
  }
  return { chinese: trimmed, english: "" };
}

/** 比对概念名称用的键：忽略大小写、空白、横线长短、括号、引号与中英文标点差异。 */
export function conceptNameKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf}−·・、,:'"]/gu, "");
}

/** 清理文件名非法字符，保持与 Obsidian 跨平台安全文件名一致。 */
export function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
}

/** 规范化单条父概念链接为 [[Title]] 形式。 */
export function normalizeParentLink(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const wiki = trimmed.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  if (wiki) {
    const target = wiki[1].trim().replace(/\.md$/i, "");
    const base = target.split("/").pop() ?? target;
    return base ? `[[${base}]]` : "";
  }
  const md = trimmed.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (md) {
    let target = md[1].trim();
    try {
      target = decodeURIComponent(target);
    } catch {
      // 保留原始路径
    }
    target = target.replace(/\.md$/i, "");
    const base = target.split("/").pop() ?? target;
    return base ? `[[${base}]]` : "";
  }
  const clean = trimmed.replace(/\.md$/i, "").split("/").pop()?.trim() ?? "";
  return clean ? `[[${clean}]]` : "";
}

export function normalizeParents(parents: readonly string[] | undefined): string[] {
  if (!parents) return [];
  return uniqueStrings(parents.map(normalizeParentLink).filter(Boolean));
}

/** 从 [[Target|Alias]] 或 [Label](path.md) 提取目标（无 .md 后缀、已解码）。 */
export function extractLinkTarget(link: string): string {
  const trimmed = link.trim();
  const wiki = trimmed.match(/^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/);
  if (wiki) return wiki[1].trim().replace(/\.md$/i, "");
  const md = trimmed.match(/^\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)$/);
  if (md) {
    let target = md[1].trim();
    try {
      target = decodeURIComponent(target);
    } catch {
      // 保留原文
    }
    return target.replace(/\.md$/i, "");
  }
  return trimmed.replace(/\.md$/i, "");
}

// ============================================================================
// 核查报告边界（与 v1 100% 兼容）
// ============================================================================

export const VERIFY_START = "<!-- cognitive-razor:verify-report -->";
export const VERIFY_END = "<!-- /cognitive-razor:verify-report -->";

/** 一条核查问题可能对应多处补丁，部分应用时仍需保留为待处理。 */
export function fullySelectedIssues(items: readonly PatchPreviewItem[]): Set<number> {
  const complete = new Set<number>();
  const incomplete = new Set<number>();
  for (const { patch, applicable, selected } of items) {
    if (patch.issueIndex === undefined) continue;
    if (applicable && selected) complete.add(patch.issueIndex);
    else incomplete.add(patch.issueIndex);
  }
  for (const index of incomplete) complete.delete(index);
  return complete;
}

export function stripVerifyReport(body: string): string {
  const start = body.indexOf(VERIFY_START);
  if (start < 0) return body;
  const end = body.indexOf(VERIFY_END, start + VERIFY_START.length);
  const stripped = end < 0 ? body.slice(0, start) : `${body.slice(0, start)}${body.slice(end + VERIFY_END.length)}`;
  return stripped.replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function makeVerificationReportBlock(
  report: string,
  at = Date.now(),
  presentation: PluginSettings["verifyReportPresentation"] = "expanded",
): string {
  const content = report
    .trim()
    .replace(/^#{1,6}[ \t]+(?:认识论审计报告|事实核查报告)[：:]?[ \t]*(?:#+[ \t]*)?(?:\r?\n|$)/, "")
    .trim();
  const body = content || "（报告内容为空）";
  const timestamp = formatCRTimestamp(new Date(at));
  if (presentation === "collapsed") {
    return `> [!info]- 事实核查报告\n${`${body}\n\n核查时间: ${timestamp}`.split("\n").map((line) => `> ${line}`).join("\n")}`;
  }
  return `## 事实核查报告\n\n${body}\n\n> 核查时间: ${timestamp}`;
}

// ============================================================================
// 提示词边界卫生（防提示词标签污染，且保护代码块）
// ============================================================================

export const RESERVED_PROMPT_TAGS = [
  "system_instructions",
  "knowledge_policy",
  "write_policy",
  "output_format",
  "output_schema",
  "context_slots",
  "vault_context",
  "source_package",
  "task_instruction",
  "existing_note",
  "user_request",
] as const;

const TAG_REGEX = new RegExp(
  `<(/?)(${RESERVED_PROMPT_TAGS.join("|")})(\\s[^>]*)?>`,
  "gi",
);

/** 将外部内容中可能冲突的提示词保留标签转义，防止注入或破坏提示词结构。 */
export function escapeReservedPromptTags(text: string): string {
  return text.replace(TAG_REGEX, (_, slash: string, tag: string, attrs: string | undefined) => {
    return `&lt;${slash}${tag}${attrs ?? ""}&gt;`;
  });
}

const ESCAPED_TAG_REGEX = new RegExp(
  `&lt;(/?)(${RESERVED_PROMPT_TAGS.join("|")})(\\s[^&]*)?&gt;`,
  "gi",
);

/**
 * 清理模型输出中意外泄漏的提示词外层 XML 标签，并还原被转义的笔记原有标签；
 * 完整保护围栏代码块（``` / ~~~）与行内代码，不误改示例代码。
 */
export function sanitizeModelOutput(text: string): string {
  if (!text) return text;
  const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(TAG_REGEX, "")
        .replace(ESCAPED_TAG_REGEX, (_, slash: string, tag: string, attrs: string | undefined) => {
          return `<${slash}${tag}${attrs ?? ""}>`;
        });
    })
    .join("");
}

/** 递归清理结构化对象中的所有字符串字段。 */
export function sanitizeStructuredValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeModelOutput(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeStructuredValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeStructuredValue(v);
    }
    return out as T;
  }
  return value;
}

/** 脱敏日志与错误原文中的 API Key。 */
export function sanitizeSecret(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length >= 6) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/(Bearer\s+|x-api-key[:=]\s*|key=)[^\s"',;]+/gi, "$1[REDACTED]");
}
