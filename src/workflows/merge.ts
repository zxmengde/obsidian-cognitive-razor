/**
 * Duplicate Merge Engine.
 *
 * Preserves v1 durability and safety invariants:
 * - Read-only impact preview (`previewImpact`)
 * - Reconnectable draft generation (`startMergeDraft`) persisted to
 *   `<pluginDir>/data/merge-drafts/<pairId>.json`
 * - Pure bigram/fact review helper (`analyzeMergeReview`) — advisory only
 * - Content-hash verification (`E321_MERGE_CONTENT_CHANGED`), fresh backlink
 *   collection at confirmation time, label renaming vs custom label preservation
 * - Durable checkpoint journal `<pluginDir>/data/duplicate-merge-operations.json`
 *   (`version: "1.0.0"`, compatible with v1) across phases
 * - Non-blocking background `reindexNote(canonicalFile.path)` after trash & cleanup
 */

import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import type { App, TFile } from "obsidian";
import { repairLatexText, unwrapMarkdownCodeFence } from "../content/renderer";
import { getSectionHeadingsForType } from "../shared/stages";
import type {
  CRFrontmatter,
  DuplicateMergeDraft,
  DuplicateMergeImpact,
  DuplicateMergeNoteSnapshot,
  DuplicateMergeOperation,
  DuplicateMergeOperationsStore,
  DuplicateMergePhase,
  DuplicatePair,
  IDuplicateStore,
  ILlmClient,
  ILogger,
  INotesStore,
  ISettingsStore,
  IVectorStore,
  LinkRepairPlan,
  Result,
  TaskRecord,
} from "../shared/types";
import {
  err,
  formatCRTimestamp,
  normalizeAliases,
  normalizeParents,
  normalizeTags,
  ok,
  sanitizeStructuredValue,
  sha256Hex,
  stripVerifyReport,
  uniqueStrings,
} from "../shared/utils";
import { dropAncestorParents } from "../storage/duplicates";
import type { PromptBuilderPort, RendererPort, SchemaValidatorPort } from "./create-expand";
import { atomicWriteText } from "./queue";
import type { TaskExecutionContext, TaskQueue } from "./queue";

export const MERGE_OPERATIONS_RELATIVE_PATH = path.join("data", "duplicate-merge-operations.json");
export const MERGE_DRAFTS_RELATIVE_DIR = path.join("data", "merge-drafts");
export const MERGE_OPERATIONS_VERSION = "1.0.0" as const;

export function mergeWorkflowId(pairId: string): string {
  return `merge-${pairId.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
}

const MERGE_PHASES: ReadonlySet<string> = new Set([
  "prepared",
  "canonical-written",
  "links-repaired",
  "canonical-indexed", // v1 checkpoint phase retained for recovery compatibility
  "redundant-trash-pending",
  "redundant-trashed",
  "completed",
  "failed",
]);

const FRONTMATTER_REGEX = /^---(?:\r\n|\n|\r)[\s\S]*?(?:\r\n|\n|\r)[ \t]*---[ \t]*(?:(?:\r\n|\n|\r)|$)/;
const HEADER_PARTS_REGEX = /^(---(?:\r\n|\n|\r))([\s\S]*?)((?:\r\n|\n|\r)[ \t]*---[ \t]*(?:(?:\r\n|\n|\r)|$))$/;
const COVERAGE_THRESHOLD = 0.6;
const STRUCTURE_ONLY = /^(?:#{1,6}\s|```|~~~|\$\$\s*$|[-*_]{3,}\s*$|\|?[\s:|-]+\|[\s:|-]*$)/;
const URL_PATTERN = /https?:\/\/[^\s)>\]\u3000-\u303f\uff00-\uffef]+/g;
const LIST_MARKER = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

// ============================================================================
// 纯函数：合并稿文字覆盖率对照（仅提示，不阻止确认）
// ============================================================================

export type MergeLineStatus = "kept" | "missing" | "plain";

export interface MergeReviewLine {
  text: string;
  status: MergeLineStatus;
}

export interface MergeSourceReview {
  lines: MergeReviewLine[];
  missingLines: number;
  missingFacts: string[];
}

export interface MergeReviewReport {
  canonical: MergeSourceReview;
  redundant: MergeSourceReview;
  totalMissingLines: number;
  allMissingFacts: string[];
}

/** 合并正文统一以主笔记名作一级标题，并清掉模型误套的围栏与转义残留。 */
export function ensureMergedHeading(body: string, canonicalName: string): string {
  const text = repairLatexText(unwrapMarkdownCodeFence(body).markdown).text.trimStart().trimEnd();
  const heading = `# ${canonicalName}`;
  if (!text) return heading;
  const lineEnd = text.indexOf("\n");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const firstLine = (lineEnd < 0 ? text : text.slice(0, lineEnd)).replace(/\r$/, "");
  if (/^#[ \t]+.*$/.test(firstLine)) {
    if (lineEnd < 0) return heading;
    const cr = text[lineEnd - 1] === "\r" ? "\r" : "";
    return `${heading}${cr}${text.slice(lineEnd)}`;
  }
  return `${heading}${eol}${eol}${text}`;
}

function mergeSourceBody(content: string): string {
  return stripVerifyReport(content.replace(FRONTMATTER_REGEX, "")).trim();
}

function normalizeForReview(text: string): string {
  return text.toLowerCase().replace(/[\s*_`#>|[\]()~=\-—–,，.。:：;；!！?？、"'“”‘’「」『』《》（）]/g, "");
}

function charBigrams(text: string): string[] {
  if (text.length < 2) return text ? [text] : [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    out.push(text.slice(i, i + 2));
  }
  return out;
}

function extractReviewFacts(text: string): Array<{ label: string; key: string }> {
  const found: Array<{ label: string; key: string }> = [];
  const formulas = text.match(/\$\$[\s\S]+?\$\$|\$[^$\n]+\$/g) ?? [];
  for (const formula of formulas) {
    found.push({ label: formula, key: formula.replace(/\s+/g, "") });
  }
  const withoutFormulas = formulas.reduce((rest, formula) => rest.replace(formula, " "), text);

  for (const match of withoutFormulas.match(URL_PATTERN) ?? []) {
    const url = match.replace(/[.,;:!?]+$/, "");
    found.push({ label: url, key: url });
  }
  for (const link of withoutFormulas.match(/\[\[[^\]\n]+\]\]/g) ?? []) {
    const target = link.slice(2, -2).split(/[|#]/)[0].trim();
    if (target) found.push({ label: link, key: `[[${target.toLowerCase()}` });
  }
  const prose = withoutFormulas
    .replace(/https?:\/\/[^\s)>\]]+|\[\[[^\]\n]+\]\]/g, " ")
    .replace(/^\s*\d+[.)]\s/gm, " ");
  for (const num of prose.match(/\d+(?:[.,]\d+)*(?:[eE][-+]?\d+)?%?/g) ?? []) {
    if (num.replace(/\D/g, "").length >= 2) {
      found.push({ label: num, key: num });
    }
  }
  return found;
}

function reviewSingleSource(sourceBody: string, mergedBody: string): MergeSourceReview {
  const normalizedDraft = normalizeForReview(mergedBody);
  const draftPairs = new Set(charBigrams(normalizedDraft));
  const draftCompact = mergedBody.replace(/\s+/g, "");
  const draftLower = mergedBody.toLowerCase().replace(/\[\[\s+/g, "[[");

  let inFence = false;
  let missingLines = 0;
  const lines = sourceBody.split(/\r?\n/).map((text): MergeReviewLine => {
    const trimmed = text.trim();
    if (/^(?:```|~~~)/.test(trimmed)) inFence = !inFence;
    if (!trimmed || STRUCTURE_ONLY.test(trimmed)) return { text, status: "plain" };
    const content = normalizeForReview(inFence ? trimmed : trimmed.replace(LIST_MARKER, ""));
    if (content.length < 2) return { text, status: "plain" };
    const pairs = charBigrams(content);
    const hits = pairs.filter((pair) => draftPairs.has(pair)).length;
    const kept = normalizedDraft.includes(content) || hits / pairs.length >= COVERAGE_THRESHOLD;
    if (!kept) missingLines += 1;
    return { text, status: kept ? "kept" : "missing" };
  });

  const missingFacts = [
    ...new Map(
      extractReviewFacts(sourceBody)
        .filter((fact) =>
          fact.key.startsWith("[[")
            ? !draftLower.includes(fact.key)
            : !draftCompact.includes(fact.key),
        )
        .map((fact) => [fact.key, fact.label]),
    ).values(),
  ];

  return { lines, missingLines, missingFacts };
}

/** 合并稿纯函数对照：比较两篇原文在合并稿中的行覆盖率及关键事实保留情况。 */
export function analyzeMergeReview(
  canonicalText: string,
  redundantText: string,
  mergedBody: string,
): MergeReviewReport {
  const canonical = reviewSingleSource(mergeSourceBody(canonicalText), mergedBody);
  const redundant = reviewSingleSource(mergeSourceBody(redundantText), mergedBody);
  const allMissingFacts = uniqueStrings([...canonical.missingFacts, ...redundant.missingFacts]);
  return {
    canonical,
    redundant,
    totalMissingLines: canonical.missingLines + redundant.missingLines,
    allMissingFacts,
  };
}

// ============================================================================
// 链接解析、掩码与改写（零 yaml 依赖）
// ============================================================================

function markdownLiteralMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;
  for (const line of text.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      mask.fill(1, offset, offset + line.length + 1);
      if (match && match[1][0] === fence.marker && match[1].length >= fence.length && !line.slice(match[0].length).trim()) {
        fence = undefined;
      }
    } else if (match) {
      fence = { marker: match[1][0], length: match[1].length };
      mask.fill(1, offset, offset + line.length + 1);
    }
    offset += line.length + 1;
  }
  for (let i = 0; i < text.length; i++) {
    if (mask[i] || text[i] !== "`" || text[i - 1] === "\\") continue;
    let length = 1;
    while (text[i + length] === "`") length++;
    const marker = "`".repeat(length);
    let end = text.indexOf(marker, i + length);
    while (end >= 0 && (mask[end] || text[end - 1] === "`" || text[end + length] === "`")) {
      end = text.indexOf(marker, end + length);
    }
    if (end >= 0) {
      mask.fill(1, i, end + length);
      i = end + length - 1;
    } else {
      i += length - 1;
    }
  }
  const comments = /<!--|%%/g;
  for (const match of text.matchAll(comments)) {
    const idx = match.index ?? 0;
    if (mask[idx]) continue;
    const endMarker = match[0] === "<!--" ? "-->" : "%%";
    const end = text.indexOf(endMarker, idx + match[0].length);
    mask.fill(1, idx, end < 0 ? text.length : end + endMarker.length);
  }
  return mask;
}

function encodeInternalPath(filePath: string): string {
  return filePath
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

function parseMarkdownDestination(text: string): { start: number; end: number; raw: string; label: string; rest: string } | undefined {
  const opener = /^\[((?:\\.|[^\\\]\n])*)\]\(/.exec(text);
  if (!opener) return undefined;
  let cursor = opener[0].length;
  while (text[cursor] === " " || text[cursor] === "\t") cursor++;
  const angled = text[cursor] === "<";
  if (angled) cursor++;
  const start = cursor;
  if (angled) {
    cursor = text.indexOf(">", cursor);
    if (cursor < 0 || /\n/.test(text.slice(start, cursor))) return undefined;
  } else {
    let depth = 0;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (/\s/.test(ch) || (ch === ")" && depth === 0)) break;
      if (ch === "\\" && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      cursor++;
    }
    if (depth !== 0) return undefined;
  }
  const end = cursor;
  if (angled) cursor++;
  const tail = /^(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?[ \t]*\)/.exec(text.slice(cursor));
  if (!tail) return undefined;
  return { start, end, raw: text.slice(start, end), label: opener[1], rest: text.slice(cursor + tail[0].length) };
}

function parseInternalNoteLink(text: string): { target: string; rest: string } | undefined {
  if (text.startsWith("[[")) {
    let depth = 0;
    for (let i = 2; i < text.length - 1; i++) {
      if (text[i] === "[") depth++;
      else if (text[i] === "]" && depth > 0) depth--;
      else if (text[i] === "]" && text[i + 1] === "]") {
        const inner = text.slice(2, i);
        const target = inner.split("|")[0].split("#")[0].trim();
        return { target, rest: text.slice(i + 2) };
      }
    }
    const native = /^\[\[([^\]]+)\]\]/.exec(text);
    if (native) {
      return { target: native[1].split("|")[0].split("#")[0].trim(), rest: text.slice(native[0].length) };
    }
    return undefined;
  }
  const dest = parseMarkdownDestination(text);
  if (!dest) return undefined;
  try {
    const target = decodeURIComponent(dest.raw.split("#")[0].replace(/\\(.)/g, "$1"));
    if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith("/")) return undefined;
    return { target, rest: dest.rest };
  } catch {
    return undefined;
  }
}

function rewriteLinkTarget(whole: string, newPath: string): string | undefined {
  const embedded = whole.startsWith("!");
  const linkText = embedded ? whole.slice(1) : whole;
  const parsed = parseInternalNoteLink(linkText);
  if (!parsed?.target || parsed.rest) return undefined;
  const prefix = embedded ? "!" : "";
  const replacementPath = /\.md$/i.test(parsed.target) ? newPath : newPath.replace(/\.md$/i, "");
  if (linkText.startsWith("[[")) {
    const inner = linkText.slice(2, -2);
    const rawTarget = inner.split("|")[0].split("#")[0].trim();
    const leading = inner.slice(0, inner.length - inner.trimStart().length);
    const suffix = inner.slice(leading.length + rawTarget.length);
    if (!/[[\]#^|%]/.test(replacementPath)) {
      return `${prefix}[[${leading}${replacementPath}${suffix}]]`;
    }
    const alias = inner.includes("|") ? inner.slice(inner.indexOf("|") + 1) : undefined;
    const heading = inner.split("|")[0].split("#").slice(1).join("#");
    const encoded = encodeInternalPath(newPath);
    const defaultLabel = (newPath.split("/").pop() ?? newPath).replace(/\.md$/i, "");
    const label = (alias ?? defaultLabel).replace(/[\\[\]*_`]/g, (c) => `\\${c}`);
    const fragment = heading ? `#${encodeURIComponent(heading).replace(/%5E/gi, "^")}` : "";
    return `${prefix}[${label}](${encoded}${fragment})`;
  }
  const dest = parseMarkdownDestination(linkText);
  if (!dest) return undefined;
  const hashIdx = dest.raw.indexOf("#");
  const fragment = hashIdx < 0 ? "" : dest.raw.slice(hashIdx);
  return `${prefix}${linkText.slice(0, dest.start)}${encodeInternalPath(newPath)}${fragment}${linkText.slice(dest.end)}`;
}

/** 若链接显示文字等于旧笔记名/文件名，则替换为合并后的新名称；保留用户自拟的显示文字。 */
function renameLinkLabel(whole: string, oldNames: ReadonlySet<string>, newName: string): string {
  const prefix = whole.startsWith("!") ? "!" : "";
  const linkText = whole.slice(prefix.length);
  if (linkText.startsWith("[[")) {
    const sep = linkText.indexOf("|");
    if (sep < 0) return whole;
    const label = linkText.slice(sep + 1, -2).trim();
    if (!oldNames.has(label) || /[[\]|]/.test(newName)) return whole;
    return `${prefix}${linkText.slice(0, sep + 1)}${newName}]]`;
  }
  const dest = parseMarkdownDestination(linkText);
  if (!dest) return whole;
  const unescaped = dest.label.replace(/\\([\\[\]*_`])/g, "$1");
  if (!oldNames.has(unescaped)) return whole;
  const escaped = newName.replace(/[\\[\]*_`]/g, (c) => `\\${c}`);
  return `${prefix}[${escaped}${linkText.slice(1 + dest.label.length)}`;
}

/**
 * 链接目标是 oldTarget（完整路径或其末段写法）时，改为指向 newPath；不匹配返回 undefined。
 * 显示文字等于旧名称的一并换成 newName。
 */
export function repointLink(whole: string, oldTarget: string, newPath: string, newName: string): string | undefined {
  const parsed = parseInternalNoteLink(whole.startsWith("!") ? whole.slice(1) : whole);
  if (!parsed || parsed.rest) return undefined;
  const target = parsed.target.replace(/\.md$/i, "");
  if (!target || (oldTarget !== target && !oldTarget.endsWith(`/${target}`))) return undefined;
  const rewritten = rewriteLinkTarget(whole, newPath);
  return rewritten && renameLinkLabel(rewritten, new Set([oldTarget.split("/").pop() ?? oldTarget]), newName);
}

function unquoteYamlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** 仅改写 frontmatter `parents:` 列表中的目标标量，保留其他字段、注释与格式。 */
export function rewriteFrontmatterParents(
  header: string,
  rewriteValue: (value: string) => { value: string; changed: boolean },
): { header: string; replacements: number } {
  const parts = HEADER_PARTS_REGEX.exec(header);
  if (!parts) return { header, replacements: 0 };
  const lines = parts[2].split(/(\r\n|\n|\r)/);
  let replacements = 0;
  let inParents = false;
  let parentsIndent = 0;

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (!inParents) {
      const flowMatch = /^([ \t]*)parents[ \t]*:[ \t]*\[(.*)\]([ \t]*(?:#.*)?)$/.exec(line);
      if (flowMatch) {
        const items = flowMatch[2].split(",").map((seg) => seg);
        let changedAny = false;
        const rebuilt = items.map((seg) => {
          const leading = seg.slice(0, seg.length - seg.trimStart().length);
          const trailing = seg.slice(seg.trimEnd().length);
          const decoded = unquoteYamlScalar(seg);
          if (decoded === null || !decoded) return seg;
          const res = rewriteValue(decoded);
          if (!res.changed) return seg;
          changedAny = true;
          replacements += 1;
          return `${leading}${JSON.stringify(res.value)}${trailing}`;
        });
        if (changedAny) {
          lines[i] = `${flowMatch[1]}parents: [${rebuilt.join(",")}]${flowMatch[3]}`;
        }
        break;
      }
      const blockMatch = /^([ \t]*)parents[ \t]*:[ \t]*(?:#.*)?$/.exec(line);
      if (blockMatch) {
        inParents = true;
        parentsIndent = blockMatch[1].length;
      }
      continue;
    }

    if (!line.trim() || /^[ \t]*#/.test(line)) continue;
    const itemMatch = /^([ \t]*)-[ \t]+(.*)$/.exec(line);
    const indent = line.length - line.trimStart().length;
    if (itemMatch && indent >= parentsIndent) {
      const rawVal = itemMatch[2];
      // 保留行尾未加引号时的注释。
      const trimmedVal = rawVal.trim();
      const decoded = unquoteYamlScalar(trimmedVal);
      if (decoded !== null) {
        const res = rewriteValue(decoded);
        if (res.changed) {
          replacements += 1;
          lines[i] = `${itemMatch[1]}- ${JSON.stringify(res.value)}`;
        }
      }
      continue;
    }
    if (indent <= parentsIndent) {
      inParents = false;
    }
  }

  if (replacements === 0) return { header, replacements: 0 };
  return { header: `${parts[1]}${lines.join("")}${parts[3]}`, replacements };
}

function linkPlanCandidates(app: App, redundant: TFile): TFile[] {
  const redundantPath = redundant.path.replace(/\.md$/i, "");
  const rawAliases: unknown = app.metadataCache.getFileCache(redundant)?.frontmatter?.aliases;
  const targets = new Set<string>([redundantPath, redundant.basename]);
  for (const alias of Array.isArray(rawAliases) ? rawAliases : typeof rawAliases === "string" ? [rawAliases] : []) {
    if (typeof alias === "string" && alias.trim()) targets.add(alias.trim());
  }
  const pointsAtRedundant = (text: unknown): boolean => {
    if (typeof text !== "string") return false;
    const trimmed = text.trim();
    const parsed = parseInternalNoteLink(trimmed.startsWith("!") ? trimmed.slice(1) : trimmed);
    return parsed !== undefined && targets.has(parsed.target.replace(/\.md$/i, ""));
  };
  return app.vault.getMarkdownFiles().filter((file) => {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) return true;
    const parents: unknown = cache.frontmatter?.parents;
    return (
      [...(cache.links ?? []), ...(cache.embeds ?? []), ...(cache.frontmatterLinks ?? [])].some((link) =>
        pointsAtRedundant(link.original),
      ) || (Array.isArray(parents) ? parents : [parents]).some(pointsAtRedundant)
    );
  });
}

function buildLinkPlan(
  app: App,
  redundant: TFile,
  canonical: TFile,
  canonicalName: string,
  snapshots: Map<string, string>,
): LinkRepairPlan {
  const redundantName: unknown = app.metadataCache.getFileCache(redundant)?.frontmatter?.name;
  const oldNames = new Set<string>([
    redundant.basename,
    ...(typeof redundantName === "string" && redundantName.trim() ? [redundantName.trim()] : []),
  ]);
  const files = app.vault.getMarkdownFiles();
  const filePaths = new Set(files.map((file) => file.path.replace(/\.md$/i, "")));
  const aliases = new Map<string, TFile[]>();
  const basenames = new Map<string, TFile[]>();

  for (const file of files) {
    basenames.set(file.basename, [...(basenames.get(file.basename) ?? []), file]);
    const rawAliases: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.aliases;
    for (const alias of Array.isArray(rawAliases) ? rawAliases : typeof rawAliases === "string" ? [rawAliases] : []) {
      if (typeof alias !== "string") continue;
      aliases.set(alias, [...(aliases.get(alias) ?? []), file]);
    }
  }

  const redundantPath = redundant.path.replace(/\.md$/i, "");
  const entries: LinkRepairPlan["entries"] = [];
  const skipped: string[] = [];

  const rewriteOne = (whole: string, filePath: string): { next: string; changed: boolean } => {
    const parsed = parseInternalNoteLink(whole.startsWith("!") ? whole.slice(1) : whole);
    if (!parsed || parsed.rest) return { next: whole, changed: false };
    const target = parsed.target.replace(/\.md$/i, "");
    const directPath = target === redundantPath;
    const uniqueFilename = target === redundant.basename && (basenames.get(redundant.basename) ?? []).length === 1;
    const aliasMatches = aliases.get(target) ?? [];
    const filenameCollision = basenames.has(target) || filePaths.has(target);
    const uniqueAlias = !filenameCollision && aliasMatches.length === 1 && aliasMatches[0].path === redundant.path;

    if (!directPath && !uniqueFilename && !uniqueAlias) {
      if (
        (aliasMatches.length > 1 && aliasMatches.some((item) => item.path === redundant.path)) ||
        (target === redundant.basename && (basenames.get(redundant.basename) ?? []).length > 1)
      ) {
        skipped.push(`${filePath}: ${whole}`);
      }
      return { next: whole, changed: false };
    }
    const rewritten = rewriteLinkTarget(whole, canonical.path);
    if (!rewritten || rewritten === whole) return { next: whole, changed: false };
    return { next: renameLinkLabel(rewritten, oldNames, canonicalName), changed: true };
  };

  for (const file of files) {
    if (file.path === canonical.path || file.path === redundant.path) continue;
    const original = snapshots.get(file.path);
    if (original === undefined) continue;

    const cache = app.metadataCache.getFileCache(file);
    const header = FRONTMATTER_REGEX.exec(original)?.[0] ?? "";
    const bodyText = original.slice(header.length);
    const bodyStart = header.length;

    let bodyContent = bodyText;
    let replacements = 0;

    const bodyLinks = new Map<number, string>(
      [...(cache?.links ?? []), ...(cache?.embeds ?? [])].map((link) => [
        link.position.start.offset,
        link.original,
      ]),
    );
    if (bodyLinks.size > 0) {
      const literalMask = markdownLiteralMask(bodyText);
      for (const [offset, whole] of [...bodyLinks].sort(([a], [b]) => b - a)) {
        const rel = offset - bodyStart;
        if (rel < 0 || rel + whole.length > bodyText.length) continue;
        if (bodyText.slice(rel, rel + whole.length) !== whole) continue;
        if (literalMask.subarray(rel, rel + whole.length).some(Boolean)) continue;
        const res = rewriteOne(whole, file.path);
        if (!res.changed) continue;
        replacements += 1;
        bodyContent = `${bodyContent.slice(0, rel)}${res.next}${bodyContent.slice(rel + whole.length)}`;
      }
    }

    let nextHeader = header;
    if (header) {
      const fmResult = rewriteFrontmatterParents(header, (val) => {
        const res = rewriteOne(val, file.path);
        return { value: res.next, changed: res.changed };
      });
      nextHeader = fmResult.header;
      replacements += fmResult.replacements;
    }

    if (replacements > 0) {
      entries.push({
        path: file.path,
        expectedContent: original,
        replacementContent: `${nextHeader}${bodyContent}`,
        replacements,
      });
    }
  }

  return {
    entries,
    replacementCount: entries.reduce((sum, entry) => sum + entry.replacements, 0),
    skipped: uniqueStrings(skipped),
  };
}

// ============================================================================
// 校验与默认 Frontmatter 序列化
// ============================================================================

function safePairFileName(pairId: string): string {
  return pairId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isValidDraftPayload(
  value: unknown,
): value is {
  body: string;
  name: string;
  aliases: string[];
  tags: string[];
  parents: string[];
  sourceUids: string[];
  conflicts: string[];
} {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  if (typeof c.body !== "string" || /^\s*---\s*(?:\r?\n|$)/.test(c.body)) return false;
  if (typeof c.name !== "string") return false;
  return ["aliases", "tags", "parents", "sourceUids", "conflicts"].every(
    (key) => Array.isArray(c[key]) && (c[key] as unknown[]).every((item) => typeof item === "string"),
  );
}

function isValidSnapshot(value: unknown): value is DuplicateMergeNoteSnapshot {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.nodeId === "string" &&
    c.nodeId.length > 0 &&
    typeof c.path === "string" &&
    c.path.length > 0 &&
    typeof c.content === "string" &&
    typeof c.contentHash === "string" &&
    !!c.frontmatter &&
    typeof c.frontmatter === "object"
  );
}

function isValidMergeOperation(value: unknown): value is DuplicateMergeOperation {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  if (
    typeof c.id !== "string" ||
    !c.id ||
    c.version !== MERGE_OPERATIONS_VERSION ||
    typeof c.phase !== "string" ||
    !MERGE_PHASES.has(c.phase) ||
    typeof c.canonicalTargetContent !== "string" ||
    !Array.isArray(c.completedPaths) ||
    !c.completedPaths.every((p) => typeof p === "string") ||
    typeof c.updatedAt !== "number"
  ) {
    return false;
  }
  const preview = c.preview as Record<string, unknown> | undefined;
  if (!preview || typeof preview !== "object") return false;
  if (
    typeof preview.pairId !== "string" ||
    typeof preview.type !== "string" ||
    typeof preview.similarity !== "number" ||
    !Number.isFinite(preview.similarity) ||
    !isValidSnapshot(preview.canonical) ||
    !isValidSnapshot(preview.redundant)
  ) {
    return false;
  }
  const draft = preview.draft as Record<string, unknown> | undefined;
  if (!draft || !isValidDraftPayload(draft)) {
    return false;
  }
  const draftRecord = preview.draft as Record<string, unknown>;
  if (
    typeof draftRecord.pairId !== "string" ||
    typeof draftRecord.canonicalNodeId !== "string" ||
    typeof draftRecord.redundantNodeId !== "string" ||
    typeof draftRecord.canonicalContentHash !== "string" ||
    typeof draftRecord.redundantContentHash !== "string"
  ) {
    return false;
  }
  const plan = preview.linkRepairPlan as Record<string, unknown> | undefined;
  if (
    !plan ||
    !Array.isArray(plan.entries) ||
    !Array.isArray(plan.skipped) ||
    typeof plan.replacementCount !== "number"
  ) {
    return false;
  }
  return true;
}

function serializeFrontmatterDefault(fm: CRFrontmatter, body: string): string {
  const quoteList = (items: string[] | undefined): string =>
    (items ?? []).map((item) => `  - ${JSON.stringify(item)}`).join("\n");
  const lines = [
    "---",
    `cruid: ${JSON.stringify(fm.cruid)}`,
    `type: ${fm.type}`,
    `name: ${JSON.stringify(fm.name)}`,
    `status: ${fm.status}`,
    `created: ${JSON.stringify(fm.created)}`,
    `updated: ${JSON.stringify(fm.updated)}`,
    fm.aliases.length > 0 ? `aliases:\n${quoteList(fm.aliases)}` : "aliases: []",
    fm.tags.length > 0 ? `tags:\n${quoteList(fm.tags)}` : "tags: []",
    fm.parents.length > 0 ? `parents:\n${quoteList(fm.parents)}` : "parents: []",
  ];
  if (fm.sourceUids && fm.sourceUids.length > 0) {
    lines.push(`sourceUids:\n${quoteList(fm.sourceUids)}`);
  }
  lines.push("---", "");
  return `${lines.join("\n")}${body}`;
}

export interface DuplicateMergeDeps {
  pluginDir: string;
  app: App;
  settingsStore: ISettingsStore;
  notesStore: INotesStore;
  vectorStore: IVectorStore;
  duplicateStore: IDuplicateStore;
  llm: ILlmClient;
  queue: TaskQueue;
  promptBuilder: PromptBuilderPort;
  schemaValidator: SchemaValidatorPort;
  renderer?: Pick<RendererPort, "renderMarkdown">;
  logger: ILogger;
  canReindex: () => Result<void>;
  reindexNote: (filePath: string) => Promise<Result<unknown>>;
  onBackgroundReindexError?: (filePath: string, error: unknown) => void;
}

export interface StartMergeDraftResult {
  taskId: string;
  workflowId: string;
  reused: boolean;
}

type MergeTaskPayload = {
  pairId: string;
  type: CRFrontmatter["type"];
  canonical: DuplicateMergeNoteSnapshot;
  redundant: DuplicateMergeNoteSnapshot;
};

export class DuplicateMergeEngine {
  private readonly deps: DuplicateMergeDeps;
  private readonly operationsPath: string;
  private readonly draftsDir: string;
  private store: DuplicateMergeOperationsStore = { version: MERGE_OPERATIONS_VERSION, operations: [] };
  private readonly activePairs = new Set<string>();
  private mutationBusy = false;
  private disposed = false;

  constructor(deps: DuplicateMergeDeps) {
    this.deps = deps;
    this.operationsPath = path.join(deps.pluginDir, MERGE_OPERATIONS_RELATIVE_PATH);
    this.draftsDir = path.join(deps.pluginDir, MERGE_DRAFTS_RELATIVE_DIR);
    this.deps.queue.registerExecutor("merge", (task, ctx) => this.executeMergeDraftTask(task, ctx));
  }

  /** 启动时加载持久化恢复日志（兼容 v1 `1.0.0` 格式）。 */
  async initialize(): Promise<Result<void>> {
    let raw: string;
    try {
      raw = await readFile(this.operationsPath, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return ok(undefined);
      this.deps.logger.warn("DuplicateMergeEngine", "无法读取合并恢复日志，已跳过恢复", {
        path: this.operationsPath,
        cause: String(cause),
      });
      return ok(undefined);
    }

    try {
      const parsed = JSON.parse(raw) as DuplicateMergeOperationsStore;
      if (parsed.version !== MERGE_OPERATIONS_VERSION || !Array.isArray(parsed.operations)) {
        this.deps.logger.warn("DuplicateMergeEngine", "合并恢复日志版本或结构无效，已跳过", {
          path: this.operationsPath,
        });
        return ok(undefined);
      }
      const valid = parsed.operations.filter(isValidMergeOperation);
      if (valid.length !== parsed.operations.length) {
        this.deps.logger.warn("DuplicateMergeEngine", "已跳过无效合并恢复记录", {
          skipped: parsed.operations.length - valid.length,
        });
      }
      this.store = { version: MERGE_OPERATIONS_VERSION, operations: valid };
      return ok(undefined);
    } catch (cause) {
      this.deps.logger.warn("DuplicateMergeEngine", "合并恢复日志不是有效 JSON，已保留原文件并跳过", {
        path: this.operationsPath,
        cause: String(cause),
      });
      return ok(undefined);
    }
  }

  getRecoveryOperations(): DuplicateMergeOperation[] {
    return this.store.operations
      .filter((op) => op.phase !== "completed")
      .map((op) => ({ ...op }));
  }

  /** 只读影响预览：不写任何文件，与实际提交复用同一链接扫描逻辑。 */
  async previewImpact(pairId: string, canonicalNodeId: string): Promise<Result<DuplicateMergeImpact>> {
    if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");
    const pair = this.deps.duplicateStore.getPair(pairId);
    if (!pair || pair.status !== "pending") {
      return err("E311_NOT_FOUND", "重复对不存在或已处理");
    }
    const redundantNodeId =
      canonicalNodeId === pair.nodeIdA ? pair.nodeIdB : canonicalNodeId === pair.nodeIdB ? pair.nodeIdA : "";
    if (!redundantNodeId) return err("E101_INVALID_INPUT", "主笔记必须属于该重复对");

    const canonical = await this.readSnapshot(canonicalNodeId);
    const redundant = await this.readSnapshot(redundantNodeId);
    if (!canonical.ok) return canonical;
    if (!redundant.ok) return redundant;

    const canonicalFile = this.deps.notesStore.getFileByCruid(canonicalNodeId);
    const redundantFile = this.deps.notesStore.getFileByCruid(redundantNodeId);
    if (!canonicalFile || !redundantFile) {
      return err("E311_NOT_FOUND", "重复对涉及的笔记已不存在");
    }

    const linkPlan = await this.planLinkRepair(
      redundantFile,
      canonicalFile,
      canonical.value.frontmatter.name,
    );
    return ok({
      pairId,
      type: pair.type,
      similarity: pair.similarity,
      canonical: {
        nodeId: canonical.value.nodeId,
        path: canonical.value.path,
        name: canonical.value.frontmatter.name,
      },
      redundant: {
        nodeId: redundant.value.nodeId,
        path: redundant.value.path,
        name: redundant.value.frontmatter.name,
      },
      linkedPaths: linkPlan.entries.map((e) => e.path),
      linkReplacements: linkPlan.replacementCount,
      ambiguousLinks: linkPlan.skipped,
    });
  }

  /** 启动合并稿生成；若同一重复对已有活跃生成任务，直接重连并返回 reused: true。 */
  async startMergeDraft(pairId: string, canonicalNodeId: string): Promise<Result<StartMergeDraftResult>> {
    if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");

    // 重连进行中的合并任务，避免重复发起 LLM 请求。
    const activeTask = this.deps.queue.getSnapshot().tasks.find(
      (task) =>
        task.stageId === "merge" &&
        (task.state === "pending" || task.state === "running") &&
        task.workflowId === `merge-${safePairFileName(pairId)}`,
    );
    if (activeTask) {
      return ok({ taskId: activeTask.id, workflowId: activeTask.workflowId, reused: true });
    }

    const pair = this.deps.duplicateStore.getPair(pairId);
    if (!pair || pair.status !== "pending") {
      return err("E311_NOT_FOUND", "重复对不存在或已处理");
    }
    const redundantNodeId =
      canonicalNodeId === pair.nodeIdA ? pair.nodeIdB : canonicalNodeId === pair.nodeIdB ? pair.nodeIdA : "";
    if (!redundantNodeId) return err("E101_INVALID_INPUT", "主笔记必须属于该重复对");

    const settings = this.deps.settingsStore.getSettings();
    const model = this.deps.llm.resolveTaskConfig(settings, "merge");
    if (!model.ok) {
      return err("E102_CONFIG_ERROR", `合并任务模型不可用: ${model.error.message}`, model.error.details);
    }

    const snapshot = await this.captureMergePayload(pair, canonicalNodeId, redundantNodeId);
    if (!snapshot.ok) return snapshot;
    const { canonical, redundant } = snapshot.value;

    const workflowId = `merge-${safePairFileName(pairId)}`;
    const enqueued = await this.deps.queue.enqueue({
      workflowId,
      nodeId: canonicalNodeId,
      stageId: "merge",
      noteTitle: `${canonical.frontmatter.name} ⇐ ${redundant.frontmatter.name}`,
      filePath: canonical.path,
      conceptType: pair.type,
      payload: snapshot.value,
    });
    if (!enqueued.ok) return enqueued;
    return ok({ taskId: enqueued.value, workflowId, reused: false });
  }

  private async captureMergePayload(
    pair: DuplicatePair,
    canonicalNodeId: string,
    redundantNodeId: string,
  ): Promise<Result<MergeTaskPayload>> {
    const canonical = await this.readSnapshot(canonicalNodeId);
    if (!canonical.ok) return canonical;
    const redundant = await this.readSnapshot(redundantNodeId);
    if (!redundant.ok) return redundant;
    return ok({ pairId: pair.id, type: pair.type, canonical: canonical.value, redundant: redundant.value });
  }

  /** 队列文件不保存 payload，重启后按重复对和两篇笔记的当前内容重建。 */
  private async restoreMergePayload(task: TaskRecord): Promise<Result<MergeTaskPayload>> {
    const pair = this.deps.duplicateStore
      .getPendingPairs()
      .find((item) => task.workflowId === `merge-${safePairFileName(item.id)}`);
    if (!pair || (task.nodeId !== pair.nodeIdA && task.nodeId !== pair.nodeIdB)) {
      return err("E311_NOT_FOUND", "重复对不存在或已处理");
    }
    const redundantNodeId = task.nodeId === pair.nodeIdA ? pair.nodeIdB : pair.nodeIdA;
    return this.captureMergePayload(pair, task.nodeId, redundantNodeId);
  }

  private async executeMergeDraftTask(
    task: TaskRecord,
    context: TaskExecutionContext,
  ): Promise<Result<void>> {
    const input = task.payload
      ? ok(task.payload as MergeTaskPayload)
      : await this.restoreMergePayload(task);
    if (!input.ok) return input;
    const payload = input.value;

    const settings = this.deps.settingsStore.getSettings();
    const resolved = this.deps.llm.resolveTaskConfig(settings, "merge");
    if (!resolved.ok) return resolved;

    const sectionOrder = getSectionHeadingsForType(payload.type);
    const stripSource = (snap: DuplicateMergeNoteSnapshot) => ({
      nodeId: snap.nodeId,
      path: snap.path,
      frontmatter: snap.frontmatter,
      content: stripVerifyReport(snap.content),
    });

    const prompt = this.deps.promptBuilder.buildMerge({
      type: payload.type,
      sectionOrder,
      canonical: stripSource(payload.canonical),
      redundant: stripSource(payload.redundant),
    });
    if (!prompt.ok) return prompt;

    context.updateProgress("正在生成合并稿");
    let received = 0;
    const response = await this.deps.llm.chat({
      providerId: resolved.value.providerId,
      providerSnapshot: resolved.value.provider,
      model: resolved.value.model,
      requestLabel: "duplicate-merge",
      attemptReason: task.attempt > 1 ? "manual-retry" : "initial",
      messages: [{ role: "user", content: prompt.value }],
      temperature: resolved.value.temperature,
      topP: resolved.value.topP,
      maxTokens: resolved.value.maxTokens,
      reasoning_effort: resolved.value.reasoningEffort,
      thinkingLevel: resolved.value.thinkingLevel,
      thinkingBudget: resolved.value.thinkingBudget,
      serviceTier: resolved.value.serviceTier,
      response_format: this.deps.schemaValidator.getSchema("merge"),
      capabilities: resolved.value.capabilities,
      signal: context.signal,
      onProgress: (delta) => {
        received += delta.length;
        context.updateProgress(`生成合并稿中 · 已接收 ${received} 字`);
      },
    });
    if (context.signal.aborted) return err("E207_PROVIDER_ABORTED", "合并稿生成已取消");
    if (!response.ok) return response;

    const validated = this.deps.schemaValidator.validate<Record<string, unknown>>(
      "merge",
      response.value.content,
    );
    if (!validated.ok) return validated;
    const sanitized = sanitizeStructuredValue(validated.value);
    if (!isValidDraftPayload(sanitized)) {
      return err("E210_MODEL_OUTPUT_INVALID", "合并稿返回字段不完整");
    }

    const canonicalName = payload.canonical.frontmatter.name;
    const suggestedName = sanitized.name.trim();
    const draft: DuplicateMergeDraft = {
      pairId: payload.pairId,
      canonicalNodeId: payload.canonical.nodeId,
      redundantNodeId: payload.redundant.nodeId,
      canonicalContentHash: payload.canonical.contentHash,
      redundantContentHash: payload.redundant.contentHash,
      body: ensureMergedHeading(sanitized.body, canonicalName),
      // 保留主笔记原名与文件名一致，模型建议的别称收进 aliases。
      name: canonicalName,
      aliases: normalizeAliases([
        ...payload.canonical.frontmatter.aliases,
        ...payload.redundant.frontmatter.aliases,
        payload.redundant.frontmatter.name,
        ...(suggestedName && suggestedName !== canonicalName ? [suggestedName] : []),
        ...sanitized.aliases,
      ]),
      tags: normalizeTags([
        ...payload.canonical.frontmatter.tags,
        ...payload.redundant.frontmatter.tags,
        ...sanitized.tags,
      ]),
      parents: dropAncestorParents(
        this.deps.app,
        this.deps.notesStore,
        normalizeParents([
          ...payload.canonical.frontmatter.parents,
          ...payload.redundant.frontmatter.parents,
          ...sanitized.parents,
        ]),
        payload.canonical.path,
      ),
      sourceUids: uniqueStrings([
        ...(payload.canonical.frontmatter.sourceUids ?? []),
        ...(payload.redundant.frontmatter.sourceUids ?? []),
        payload.redundant.nodeId,
        ...sanitized.sourceUids,
      ]),
      conflicts: uniqueStrings(sanitized.conflicts),
    };

    const draftPath = this.getDraftPath(payload.pairId);
    const saved = await atomicWriteText(draftPath, JSON.stringify(draft, null, 2));
    if (!saved.ok) return saved;
    return ok(undefined);
  }

  async loadMergeDraft(pairId: string): Promise<Result<DuplicateMergeDraft | null>> {
    const draftPath = this.getDraftPath(pairId);
    try {
      const raw = await readFile(draftPath, "utf8");
      const parsed = JSON.parse(raw) as DuplicateMergeDraft;
      if (!isValidDraftPayload(parsed) || typeof parsed.pairId !== "string") {
        return err("E310_INVALID_STATE", "合并草稿文件损坏");
      }
      return ok(parsed);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return ok(null);
      return err("E303_STORAGE_ERROR", `读取合并草稿失败: ${draftPath}`, cause);
    }
  }

  /**
   * 确认执行合并：
   * 1) 校验嵌入服务就绪（开启语义索引时）；
   * 2) 校验两篇笔记 contentHash 与草稿一致，否则返回 E321_MERGE_CONTENT_CHANGED；
   * 3) 确认时刻重新收集反向链接；
   * 4) 按阶段落盘检查点，原子替换主笔记与引用笔记，确认冗余笔记未改后再移入回收站；
   * 5) 清理重复对与冗余向量后立即返回，主笔记向量刷新异步在后台执行（不阻塞弹窗关闭）。
   */
  async confirmMerge(
    draft: DuplicateMergeDraft,
    onPhase?: (phase: DuplicateMergePhase) => void,
  ): Promise<Result<DuplicateMergeOperation>> {
    return this.runExclusive(async () => {
      if (this.activePairs.has(draft.pairId)) {
        return err("E320_TASK_CONFLICT", "该重复对正在处理中");
      }
      this.activePairs.add(draft.pairId);
      try {
        return await this.confirmMergeInternal(draft, onPhase);
      } finally {
        this.activePairs.delete(draft.pairId);
      }
    });
  }

  private async confirmMergeInternal(
    draft: DuplicateMergeDraft,
    onPhase?: (phase: DuplicateMergePhase) => void,
  ): Promise<Result<DuplicateMergeOperation>> {
    const pair = this.deps.duplicateStore.getPair(draft.pairId);
    if (!pair || pair.status !== "pending") {
      return err("E311_NOT_FOUND", "重复对不存在或已处理");
    }

    if (this.deps.settingsStore.getSettings().enableSemanticIndexing) {
      const ready = this.deps.canReindex();
      if (!ready.ok) return ready;
    }

    const canonical = await this.readSnapshot(draft.canonicalNodeId);
    const redundant = await this.readSnapshot(draft.redundantNodeId);
    if (!canonical.ok) return canonical;
    if (!redundant.ok) return redundant;

    if (
      canonical.value.contentHash !== draft.canonicalContentHash ||
      redundant.value.contentHash !== draft.redundantContentHash
    ) {
      return err("E321_MERGE_CONTENT_CHANGED", "合并草稿生成后笔记已修改，请重新生成并检查草稿");
    }

    const canonicalFile = this.deps.notesStore.getFileByCruid(draft.canonicalNodeId);
    const redundantFile = this.deps.notesStore.getFileByCruid(draft.redundantNodeId);
    if (!canonicalFile || !redundantFile) {
      return err("E311_NOT_FOUND", "重复对涉及的笔记已不存在");
    }

    const canonicalName = canonical.value.frontmatter.name;
    const extraAlias = draft.name.trim() && draft.name.trim() !== canonicalName ? [draft.name.trim()] : [];
    const targetFm: CRFrontmatter = {
      ...canonical.value.frontmatter,
      name: canonicalName,
      updated: formatCRTimestamp(),
      // 合并会剥离旧核查报告并重写正文，已核查状态不再成立。
      status: canonical.value.frontmatter.status === "evergreen" ? "draft" : canonical.value.frontmatter.status,
      aliases: normalizeAliases([...draft.aliases, ...extraAlias]),
      tags: normalizeTags(draft.tags),
      parents: normalizeParents(uniqueStrings(draft.parents)),
      sourceUids: uniqueStrings(draft.sourceUids),
    };

    // 确认时刻重新收集反向链接，修复草稿生成后新增的链接。
    const linkRepairPlan = await this.planLinkRepair(redundantFile, canonicalFile, targetFm.name);
    if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");

    // 用户可能在预览中改过正文，写入前再统一一次。
    const normalizedBody = ensureMergedHeading(draft.body, canonicalName);
    const targetContent = this.deps.renderer?.renderMarkdown
      ? this.deps.renderer.renderMarkdown(targetFm, normalizedBody, canonical.value.content)
      : serializeFrontmatterDefault(targetFm, normalizedBody);

    const operation: DuplicateMergeOperation = {
      id: `${draft.pairId}:${draft.canonicalNodeId}`,
      version: MERGE_OPERATIONS_VERSION,
      phase: "prepared",
      preview: {
        pairId: draft.pairId,
        type: pair.type,
        similarity: pair.similarity,
        canonical: canonical.value,
        redundant: redundant.value,
        draft,
        linkRepairPlan,
      },
      canonicalTargetContent: targetContent,
      completedPaths: [],
      updatedAt: Date.now(),
    };

    this.store.operations = [
      ...this.store.operations.filter((item) => item.id !== operation.id),
      operation,
    ];
    const saved = await this.saveOperations();
    if (!saved.ok) return saved;
    onPhase?.("prepared");
    return this.executeOperation(operation, onPhase);
  }

  async resumeMerge(
    operationId: string,
    onPhase?: (phase: DuplicateMergePhase) => void,
  ): Promise<Result<DuplicateMergeOperation>> {
    return this.runExclusive(async () => {
      const operation = this.store.operations.find((item) => item.id === operationId);
      if (!operation) return err("E311_NOT_FOUND", "合并恢复记录不存在");
      const pairId = operation.preview.pairId;
      if (this.activePairs.has(pairId)) {
        return err("E320_TASK_CONFLICT", "该重复对正在处理中");
      }
      this.activePairs.add(pairId);
      try {
        return await this.executeOperation(operation, onPhase);
      } finally {
        this.activePairs.delete(pairId);
      }
    });
  }

  async discardRecovery(operationId: string): Promise<Result<void>> {
    return this.runExclusive(async () => {
      const prev = this.store.operations;
      if (!prev.some((op) => op.id === operationId)) {
        return err("E311_NOT_FOUND", "合并恢复记录不存在");
      }
      this.store.operations = prev.filter((op) => op.id !== operationId);
      const saved = await this.saveOperations();
      if (!saved.ok) {
        this.store.operations = prev;
        return saved;
      }
      return ok(undefined);
    });
  }

  dispose(): void {
    this.disposed = true;
  }

  private async executeOperation(
    operation: DuplicateMergeOperation,
    onPhase?: (phase: DuplicateMergePhase) => void,
  ): Promise<Result<DuplicateMergeOperation>> {
    if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");

    if (operation.phase === "failed") {
      operation.phase = operation.completedPaths.includes(operation.preview.canonical.path)
        ? "canonical-written"
        : "prepared";
    }
    const preview = operation.preview;
    const canonicalFile = this.deps.notesStore.getFileByCruid(preview.draft.canonicalNodeId);
    const redundantFile = this.deps.notesStore.getFileByCruid(preview.draft.redundantNodeId);
    if (!canonicalFile) return this.failOperation(operation, "E311_NOT_FOUND", "主笔记不存在");

    const pastTrashBoundary =
      operation.phase === "redundant-trash-pending" ||
      operation.phase === "redundant-trashed" ||
      operation.phase === "completed";
    if (!pastTrashBoundary && !redundantFile) {
      return this.failOperation(operation, "E311_NOT_FOUND", "冗余笔记不存在");
    }

    // 1) prepared -> canonical-written
    if (operation.phase === "prepared") {
      if (
        preview.canonical.contentHash !== preview.draft.canonicalContentHash ||
        preview.redundant.contentHash !== preview.draft.redundantContentHash
      ) {
        return this.failOperation(
          operation,
          "E321_MERGE_CONTENT_CHANGED",
          "恢复记录中的笔记快照与草稿不一致，请重新生成合并草稿",
        );
      }
      const replaced = await this.deps.notesStore.replaceIfUnchanged(
        canonicalFile.path,
        preview.canonical.content,
        operation.canonicalTargetContent,
      );
      if (replaced === "missing") return this.failOperation(operation, "E311_NOT_FOUND", "主笔记不存在");
      if (replaced === "conflict") {
        return this.failOperation(
          operation,
          "E321_MERGE_CONTENT_CHANGED",
          "主笔记在确认后已修改，未覆盖；请重新生成并检查合并草稿",
        );
      }
      operation.phase = "canonical-written";
      if (!operation.completedPaths.includes(canonicalFile.path)) {
        operation.completedPaths.push(canonicalFile.path);
      }
      const cp = await this.checkpoint(operation);
      if (!cp.ok) return cp;
      onPhase?.("canonical-written");
    }

    // 2) canonical-written -> links-repaired
    if (operation.phase === "canonical-written") {
      const targetName = preview.canonical.frontmatter.name;
      for (const entry of preview.linkRepairPlan.entries) {
        if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");
        const abstractFile = this.deps.app.vault.getAbstractFileByPath(entry.path);
        if (!abstractFile || !("extension" in abstractFile)) continue;
        const current = await this.deps.app.vault.read(abstractFile as TFile);
        if (current === entry.replacementContent) {
          if (!operation.completedPaths.includes(entry.path)) {
            operation.completedPaths.push(entry.path);
          }
          continue;
        }
        // 引用笔记在预览后被修改时，按其当前正文重新计算链接替换，不覆盖用户新编辑。
        const nextContent =
          current === entry.expectedContent
            ? entry.replacementContent
            : buildLinkPlan(
                this.deps.app,
                redundantFile!,
                canonicalFile,
                targetName,
                new Map([[entry.path, current]]),
              ).entries[0]?.replacementContent;
        if (nextContent === undefined) continue;
        const replaced = await this.deps.notesStore.replaceIfUnchanged(entry.path, current, nextContent);
        if (replaced === "conflict") {
          return this.failOperation(
            operation,
            "E321_MERGE_CONTENT_CHANGED",
            `引用笔记在链接修复前已修改，未覆盖：${entry.path}`,
          );
        }
        if (replaced === "updated" && !operation.completedPaths.includes(entry.path)) {
          operation.completedPaths.push(entry.path);
        }
      }
      operation.phase = "links-repaired";
      const cp = await this.checkpoint(operation);
      if (!cp.ok) return cp;
      onPhase?.("links-repaired");
    }

    // 兼容 v1 的 "canonical-indexed" 检查点阶段，直接推进到 redundant-trash-pending。
    const currentPhase: string = operation.phase;
    if (currentPhase === "links-repaired" || currentPhase === "canonical-indexed") {
      operation.phase = "redundant-trash-pending";
      const cp = await this.checkpoint(operation);
      if (!cp.ok) return cp;
      onPhase?.("redundant-trash-pending");
    }

    // 3) redundant-trash-pending -> redundant-trashed
    if (operation.phase === "redundant-trash-pending") {
      if (!redundantFile) {
        operation.phase = "redundant-trashed";
        const cp = await this.checkpoint(operation);
        if (!cp.ok) return cp;
        onPhase?.("redundant-trashed");
      } else {
        const currentRedundant = await this.deps.app.vault.read(redundantFile);
        if (currentRedundant !== preview.redundant.content) {
          return this.failOperation(
            operation,
            "E321_MERGE_CONTENT_CHANGED",
            "冗余笔记在合并期间已修改，未移入回收站",
          );
        }
        if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");
        const trashed = await this.deps.notesStore.trashFile(redundantFile);
        if (!trashed.ok) {
          return this.failOperation(operation, trashed.error.code, trashed.error.message);
        }
        operation.phase = "redundant-trashed";
        const cp = await this.checkpoint(operation);
        if (!cp.ok) return cp;
        onPhase?.("redundant-trashed");
      }
    }

    // 4) redundant-trashed -> completed
    if (operation.phase === "redundant-trashed") {
      const removedPairs = await this.deps.duplicateStore.removePairsByNodeId(preview.draft.redundantNodeId);
      if (!removedPairs.ok) {
        return this.failOperation(operation, removedPairs.error.code, removedPairs.error.message);
      }
      const deletedVec = await this.deps.vectorStore.delete(preview.draft.redundantNodeId);
      if (!deletedVec.ok) {
        this.deps.logger.warn("DuplicateMergeEngine", "删除冗余节点向量失败", {
          nodeId: preview.draft.redundantNodeId,
          error: deletedVec.error,
        });
      }

      operation.phase = "completed";
      this.store.operations = this.store.operations.filter((item) => item.id !== operation.id);
      const cp = await this.checkpoint(operation);
      if (!cp.ok) {
        operation.phase = "redundant-trashed";
        this.store.operations.push(operation);
        return cp;
      }
      // 合并完成后清理磁盘草稿文件，避免下次重启误把旧草稿标为待审阅。
      await unlink(this.getDraftPath(preview.pairId)).catch(() => undefined);
      onPhase?.("completed");

      // 非阻塞加速：异步后台刷新主笔记向量，弹窗立即关闭而不卡在嵌入冷启动。
      if (this.deps.settingsStore.getSettings().enableSemanticIndexing) {
        const canonicalPath = canonicalFile.path;
        Promise.resolve()
          .then(() => this.deps.reindexNote(canonicalPath))
          .then((res) => {
            if (!res.ok) {
              this.deps.logger.warn("DuplicateMergeEngine", "合并后后台刷新主笔记向量失败", {
                canonicalPath,
                error: res.error,
              });
              this.deps.onBackgroundReindexError?.(canonicalPath, res.error);
            }
          })
          .catch((cause) => {
            this.deps.logger.warn("DuplicateMergeEngine", "合并后后台刷新主笔记向量异常", {
              canonicalPath,
              cause: String(cause),
            });
            this.deps.onBackgroundReindexError?.(canonicalPath, cause);
          });
      }
    }

    return ok(operation);
  }

  private async runExclusive<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    if (this.disposed) return err("E310_INVALID_STATE", "合并服务已停止");
    if (this.mutationBusy) {
      return err("E320_TASK_CONFLICT", "另一项合并或恢复操作正在执行，请等待完成");
    }
    this.mutationBusy = true;
    try {
      return await fn();
    } finally {
      this.mutationBusy = false;
    }
  }

  private async readSnapshot(nodeId: string): Promise<Result<DuplicateMergeNoteSnapshot>> {
    const file = this.deps.notesStore.getFileByCruid(nodeId);
    if (!file) return err("E311_NOT_FOUND", `笔记不存在: ${nodeId}`);
    const note = await this.deps.notesStore.readNote(file);
    if (!note.ok) return note;
    return ok({
      nodeId,
      path: file.path,
      content: note.value.raw,
      contentHash: sha256Hex(note.value.raw),
      frontmatter: note.value.frontmatter,
    });
  }

  private async planLinkRepair(
    redundant: TFile,
    canonical: TFile,
    canonicalName: string,
  ): Promise<LinkRepairPlan> {
    const snapshots = new Map<string, string>();
    for (const file of linkPlanCandidates(this.deps.app, redundant)) {
      if (file.path !== canonical.path && file.path !== redundant.path) {
        snapshots.set(file.path, await this.deps.app.vault.cachedRead(file));
      }
    }
    return buildLinkPlan(this.deps.app, redundant, canonical, canonicalName, snapshots);
  }

  private getDraftPath(pairId: string): string {
    return path.join(this.draftsDir, `${safePairFileName(pairId)}.json`);
  }

  private async failOperation(
    operation: DuplicateMergeOperation,
    code: string,
    message: string,
  ): Promise<Result<DuplicateMergeOperation>> {
    if (operation.phase !== "redundant-trash-pending" && operation.phase !== "redundant-trashed") {
      operation.phase = "failed";
    }
    operation.error = { code, message };
    operation.updatedAt = Date.now();
    await this.saveOperations();
    return err(code as Parameters<typeof err>[0], message, { operationId: operation.id });
  }

  private async checkpoint(operation: DuplicateMergeOperation): Promise<Result<DuplicateMergeOperation>> {
    const saved = await this.saveOperations();
    if (!saved.ok) {
      operation.error = {
        code: saved.error.code,
        message: "合并检查点保存失败，后续步骤已暂停；请修复存储后继续恢复",
      };
      this.deps.logger.error("DuplicateMergeEngine", "合并检查点保存失败", undefined, {
        operationId: operation.id,
        phase: operation.phase,
        error: saved.error,
      });
      return err(saved.error.code, operation.error.message, {
        operationId: operation.id,
        phase: operation.phase,
      });
    }
    return ok(operation);
  }

  private saveOperations(): Promise<Result<void>> {
    const now = Date.now();
    for (const op of this.store.operations) op.updatedAt = now;
    return atomicWriteText(this.operationsPath, JSON.stringify(this.store, null, 2));
  }
}
