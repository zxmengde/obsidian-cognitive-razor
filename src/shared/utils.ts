/**
 * Cognitive Razor v2 纯函数工具集
 */

import { createHash, randomUUID } from "node:crypto";
import type { CRType, ConceptName, Err, ErrorCode, Ok, PatchPreviewItem, PluginSettings } from "./types";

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

function dedupeBy(items: readonly string[], key: (item: string) => string): string[] {
  const seen = new Map<string, string>();
  for (const item of items) {
    const k = key(item);
    if (!seen.has(k)) seen.set(k, item);
  }
  return [...seen.values()];
}

/** 别名按 NFKC + 小写去重，保留首次出现的写法；简繁体是不同写法，均保留。 */
export function normalizeAliases(items: readonly string[] | undefined): string[] {
  return dedupeBy(uniqueStrings(items), (item) => item.normalize("NFKC").toLowerCase());
}

/** 清理为 Obsidian 可识别的标签，忽略大小写与连字符/下划线差异去重（`/` 层级仍区分）。 */
export function normalizeTags(items: readonly string[] | undefined): string[] {
  const cleaned = uniqueStrings(items)
    .map((item) => item.replace(/^#+/, "").trim())
    // Obsidian 标签不允许空白，也不能只由数字和 / _ - 组成。
    .filter((tag) => tag !== "" && !/\s/.test(tag) && /[^\d/_-]/.test(tag));
  return dedupeBy(cleaned, (tag) => tag.normalize("NFKC").toLowerCase().replace(/[-_]+/g, ""));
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

const CONCEPT_GREEK_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  pi: "π",
  sigma: "σ",
  phi: "φ",
  varphi: "φ",
  psi: "ψ",
  omega: "ω",
  Delta: "Δ",
  Gamma: "Γ",
  Lambda: "Λ",
  Sigma: "Σ",
  Omega: "Ω",
});

/** 剥离概念名称中偶发混入的 `$` 与 LaTeX 样式命令，避免生成非法文件名或转义链接。 */
export function stripConceptNameMarkup(name: string): string {
  if (!name.includes("$") && !name.includes("**") && !name.includes("__") && !name.includes("\\")) {
    return name.trim();
  }
  const cleanInner = (raw: string): string => {
    let text = raw;
    // 最多展开两层字体包装命令（如 \mathrm{\mathbf{X}}）。
    for (let i = 0; i < 2; i++) {
      const next = text.replace(/\\(?:mathrm|text|mathbf|mathcal|mathit|operatorname)\s*\{([^{}]*)\}/g, "$1");
      if (next === text) break;
      text = next;
    }
    text = text.replace(/\\([A-Za-z]+)/g, (_full, cmd: string) => CONCEPT_GREEK_COMMANDS[cmd] ?? cmd);
    text = text.replace(/\^([+-])/g, "$1");
    return text.replace(/[{}]/g, "").replace(/[\\$]/g, "");
  };
  return name
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\$([^$]+)\$/g, (_, inner: string) => cleanInner(inner))
    .replace(/[\\$]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 清理文件名非法字符，保持与 Obsidian 跨平台安全文件名一致。 */
export function sanitizeFileName(name: string): string {
  return stripConceptNameMarkup(name).replace(/\$/g, "").replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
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

export type DuplicateCategory = "likely-duplicate" | "cross-branch" | "same-parent";

export interface DuplicateClassification {
  category: DuplicateCategory;
  lexicalDuplicate: boolean;
  sharedParents: string[];
}

const EN_DUPLICATE_STOPWORDS = new Set([
  "the",
  "of",
  "and",
  "in",
  "for",
  "a",
  "an",
  "to",
  "theory",
  "model",
  "models",
]);

const ZH_DISCIPLINE_AFFIXES = new Set([
  "物理学",
  "化学",
  "力学",
  "工程学",
  "材料学",
  "科学",
  "物理",
  "材料",
  "工程",
]);

function normalizeEnglishTokens(english: string): Set<string> {
  const out = new Set<string>();
  const parts = english.normalize("NFKC").toLowerCase().split(/[^a-z0-9]+/);
  for (const raw of parts) {
    if (!raw || EN_DUPLICATE_STOPWORDS.has(raw)) continue;
    const singular = raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    out.add(singular);
  }
  return out;
}

function normalizeChineseCore(chinese: string): string {
  return chinese.normalize("NFKC").toLowerCase().replace(/[\s·\-–—_()（）]/g, "");
}

function normalizeParentLabel(raw: string): string {
  const target = extractLinkTarget(raw);
  return (target.split("/").pop() ?? target).trim();
}

function hasLexicalDuplicate(nameA: string, nameB: string): boolean {
  const parsedA = parseConceptName(nameA);
  const parsedB = parseConceptName(nameB);
  const enNormA = parsedA.english.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const enNormB = parsedB.english.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const enTokensA = enNormA ? normalizeEnglishTokens(parsedA.english) : new Set<string>();
  const enTokensB = enNormB ? normalizeEnglishTokens(parsedB.english) : new Set<string>();

  if (enTokensA.size > 0 && enTokensB.size > 0) {
    if (enNormA === enNormB) return true;
    let inter = 0;
    for (const tok of enTokensA) {
      if (enTokensB.has(tok)) inter += 1;
    }
    const union = enTokensA.size + enTokensB.size - inter;
    const minSize = Math.min(enTokensA.size, enTokensB.size);
    if (minSize === 1 && enTokensA.size === 1 && enTokensB.size === 1 && inter === 1) return true;
    if (minSize >= 2 && union > 0 && inter / union >= 0.75) return true;
    return false;
  }

  const zhA = normalizeChineseCore(parsedA.chinese);
  const zhB = normalizeChineseCore(parsedB.chinese);
  if (!zhA || !zhB) return false;
  if (zhA === zhB) return true;
  const [shorter, longer] = zhA.length <= zhB.length ? [zhA, zhB] : [zhB, zhA];
  if (shorter.length >= 5 && longer.includes(shorter) && shorter.length / longer.length >= 0.65) {
    const idx = longer.indexOf(shorter);
    const diff = `${longer.slice(0, idx)}${longer.slice(idx + shorter.length)}`;
    if (!ZH_DISCIPLINE_AFFIXES.has(diff)) return true;
  }
  return false;
}

/** 将相似候选划分为疑似重复、跨分支启发与同父并列三类（纯本地计算，无模型请求）。 */
export function classifyDuplicatePair(input: {
  nameA: string;
  nameB: string;
  parentsA: readonly string[];
  parentsB: readonly string[];
  similarity: number;
  hasDraft?: boolean;
}): DuplicateClassification {
  const parentsA = input.parentsA.map(normalizeParentLabel).filter(Boolean);
  const parentsBSet = new Set(input.parentsB.map(normalizeParentLabel).filter(Boolean).map((p) => p.toLowerCase()));
  const sharedParents: string[] = [];
  const seenShared = new Set<string>();
  for (const label of parentsA) {
    const key = label.toLowerCase();
    if (parentsBSet.has(key) && !seenShared.has(key)) {
      seenShared.add(key);
      sharedParents.push(label);
    }
  }

  const lexicalDuplicate = hasLexicalDuplicate(input.nameA, input.nameB);
  let category: DuplicateCategory;
  if (input.hasDraft || lexicalDuplicate || (input.similarity >= 0.9 && sharedParents.length === 0)) {
    category = "likely-duplicate";
  } else if (sharedParents.length > 0) {
    category = "same-parent";
  } else {
    category = "cross-branch";
  }
  return { category, lexicalDuplicate, sharedParents };
}

/** 判断领域名称是否为无实质分类价值的兜底杂项桶（如「其他社会科学」「Other ...」）。 */
export function isResidualDomainBucket(name: ConceptName): boolean {
  const zh = name.chinese.trim();
  const en = name.english.trim();
  return (
    /^(?:其他|其它|其余|杂项|未分类)/.test(zh) ||
    /^(?:other\b|misc(?:ellaneous)?\b|general\s+and\s+other\b)/i.test(en)
  );
}

/** 合并重复笔记时推荐更规范的主保留节点（纯本地启发式，不发模型请求）。 */
export function recommendCanonicalNode(input: {
  type: CRType;
  nodeIdA: string;
  nameA: string;
  nodeIdB: string;
  nameB: string;
  backlinkCountA?: number;
  backlinkCountB?: number;
}): { canonicalNodeId: string; reason: string } {
  const parsedA = parseConceptName(input.nameA);
  const parsedB = parseConceptName(input.nameB);
  const hasBilingual = (name: ConceptName) => name.chinese.trim().length > 0 && /[A-Za-z]/.test(name.english);

  const biA = hasBilingual(parsedA);
  const biB = hasBilingual(parsedB);
  if (biA !== biB) {
    return { canonicalNodeId: biA ? input.nodeIdA : input.nodeIdB, reason: "双语名称完整" };
  }

  if (input.type === "domain") {
    const resA = isResidualDomainBucket(parsedA);
    const resB = isResidualDomainBucket(parsedB);
    if (resA !== resB) {
      return { canonicalNodeId: resA ? input.nodeIdB : input.nodeIdA, reason: "非兜底分类名" };
    }

    const zhA = parsedA.chinese.trim();
    const zhB = parsedB.chinese.trim();
    const narrowOrCompoundSuffix = /^(?:化学|物理学?|工程|技术|理论|方法|[与和及、].+)$/;
    if (zhA.length >= 2 && zhB.startsWith(zhA) && narrowOrCompoundSuffix.test(zhB.slice(zhA.length))) {
      return { canonicalNodeId: input.nodeIdA, reason: "更通行的基础学科名" };
    }
    if (zhB.length >= 2 && zhA.startsWith(zhB) && narrowOrCompoundSuffix.test(zhA.slice(zhB.length))) {
      return { canonicalNodeId: input.nodeIdB, reason: "更通行的基础学科名" };
    }

    const compA = /[与和及、]/.test(zhA);
    const compB = /[与和及、]/.test(zhB);
    if (compA !== compB) {
      return { canonicalNodeId: compA ? input.nodeIdB : input.nodeIdA, reason: "单一标准学科名" };
    }
  }

  if (
    input.backlinkCountA !== undefined &&
    input.backlinkCountB !== undefined &&
    input.backlinkCountA !== input.backlinkCountB
  ) {
    return {
      canonicalNodeId: input.backlinkCountA > input.backlinkCountB ? input.nodeIdA : input.nodeIdB,
      reason: "被引用更多",
    };
  }

  return { canonicalNodeId: input.nodeIdA, reason: "" };
}

/** 脱敏日志与错误原文中的 API Key。 */
export function sanitizeSecret(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length >= 6) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/(Bearer\s+|x-api-key[:=]\s*|key=)[^\s"',;]+/gi, "$1[REDACTED]");
}
