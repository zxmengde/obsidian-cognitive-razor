/**
 * Markdown 渲染器、LaTeX 修复与定位引文插入。
 */

import { normalizePath } from "obsidian";
import { FIELD_HEADINGS, getWriteStages } from "../shared/stages";
import type { CRType, DirectoryScheme, UrlCitation } from "../shared/types";
import { sanitizeFileName, stripConceptNameMarkup } from "../shared/utils";

// ============================================================================
// Markdown 代码掩码与外部 URL 规范化
// ============================================================================

/** 生成与 UTF-16 偏移完全对齐的围栏/行内代码掩码（1 表示代码内）。 */
export function markdownCodeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;
  for (const line of text.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      mask.fill(1, offset, Math.min(text.length, offset + line.length + 1));
      if (match && match[1][0] === fence.marker && match[1].length >= fence.length && !line.slice(match[0].length).trim()) {
        fence = undefined;
      }
    } else if (match) {
      fence = { marker: match[1][0], length: match[1].length };
      mask.fill(1, offset, Math.min(text.length, offset + line.length + 1));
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
  return mask;
}

const MAX_EXTERNAL_URL_LENGTH = 2048;

/** 仅接受外部 HTTP(S) 链接，剥离凭据与 utm_* 追踪参数，并对括号做安全编码。 */
export function normalizeExternalHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > MAX_EXTERNAL_URL_LENGTH) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.search = url.search
      .slice(1)
      .split("&")
      .filter((part) => {
        try {
          return !/^utm_/i.test(decodeURIComponent(part.split("=", 1)[0].replace(/\+/g, " ")));
        } catch {
          return true;
        }
      })
      .join("&");
    return url.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
  } catch {
    return undefined;
  }
}

// ============================================================================
// LaTeX 修复（严格跳过围栏代码块与行内代码）
// ============================================================================

const CODE_SEGMENT_RE = /(^|\r?\n)([ \t]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?\r?\n\2\3[ \t]*(?=\r?\n|$)|(`+)([^\n`]|(?<!`)\n(?!`))*?\4/g;

const TAB_LATEX_SUFFIX = "ext(?:bf|it|rm|tt|sf|sc|style|normal)?|heta|imes|au|ilde|o|op|riangle(?:down|left|right)?|an|anh|frac|binom|herefore|iny|ag";
const CR_LATEX_SUFFIX = "ight(?:arrow|harpoonup|harpoondown|leftharpoons|squigarrow)?|ho|angle|ceil|floor|ef|m|brace|brack|estriction|vert|Vert";
const NL_LATEX_SUFFIX = "eq|e|abla|u|otin|ot|i|exists|sim|less|gtr|mid|parallel|vdash|Models|atural|earrow|warrow";

const TAB_LATEX_CMD_RE = new RegExp(`\\t(${TAB_LATEX_SUFFIX})(?![a-zA-Z])`, "g");
const CR_LATEX_CMD_RE = new RegExp(`\\r(?!\\n)(${CR_LATEX_SUFFIX})(?![a-zA-Z])`, "g");
const INLINE_NL_LATEX_CMD_RE = new RegExp(`\\n(${NL_LATEX_SUFFIX})(?![a-zA-Z])`, "g");

const MATH_SEGMENT_RE = new RegExp(
  `\\$\\$[\\s\\S]+?\\$\\$|(?<!\\\\)\\$(?!\\$)(?:\\\\.|[^$\\\\\\n]|\\n(?=(?:${NL_LATEX_SUFFIX})(?![a-zA-Z])))+(?<!\\\\)\\$`,
  "g",
);

const BLOCK_BRACKET_MATH_RE = /(^|[\s\n，。；：！？(（])\\\[([\s\S]+?)\\\](?=$|[\s\n，。；：！？)）.,;:])/g;
const INLINE_PAREN_MATH_RE = /\\\(([^\n]+?)\\\)/g;
const DISPLAY_MATH_RE = /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g;
const MATH_SIGNAL_RE = /\\[a-zA-Z]+|[=^_+<>∑∏∫∞±×÷≠≤≥≈∈∉⊂⊃∪∩]|[\n]/;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function repairControlCharEscapes(segment: string): string {
  let hasCtrl = false;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code === 0x0c || code === 0x08) {
      hasCtrl = true;
      break;
    }
  }
  if (!hasCtrl) return segment;

  let out = "";
  let last = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if ((code === 0x0c || code === 0x08) && i + 1 < segment.length && isAsciiLetter(segment.charCodeAt(i + 1))) {
      out += segment.slice(last, i) + (code === 0x0c ? "\\f" : "\\b");
      last = i + 1;
    }
  }
  return last === 0 ? segment : out + segment.slice(last);
}

// 以 \n 开头的 LaTeX/AMS/KaTeX 命令后缀；命中时说明反斜杠-n 是命令的一部分，不能当换行处理。
const ESCAPED_NL_LATEX_CMD_RE = /^(?:abla|u|eq|e|ot|otin|exists|i|atural|less|gtr|leq|geq|leqq|geqq|leqslant|geqslant|sim|simeq|approx|cong|equiv|mid|shortmid|parallel|shortparallel|vdash|vDash|Vdash|VDash|models|Models|subset|supset|subseteq|supseteq|subseteqq|supseteqq|sqsubseteq|sqsupseteq|in|leftarrow|rightarrow|leftrightarrow|Leftarrow|Rightarrow|Leftrightarrow|olimits|ormal(?:size|font|color)|onumber|otag|obreak(?:space)?|olinebreak|opagebreak|ew(?:line|command|environment|theorem|page|length|counter)|oindent|eg(?:thin|med|thick)space|eg|earrow|warrow|prec|succ|preceq|succeq|preccurlyeq|succcurlyeq|triangleleft|triangleright|trianglelefteq|trianglerighteq|gtrless|lessgtr|ull)(?![a-zA-Z])/;

/** 检查非代码片段是否含明确的转义 Markdown 换行信号，避开奇数反斜杠与 LaTeX 命令。 */
function hasEscapedMarkdownNewlineSignal(segment: string): boolean {
  const re = /(\\*)\\n/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    const slashes = match[1];
    if (slashes.length % 2 === 1) continue;
    const rest = segment.slice(match.index + match[0].length);
    if (ESCAPED_NL_LATEX_CMD_RE.test(rest)) continue;
    if (
      rest.startsWith("\\n")
      || /^(?:#{1,6}[ \t]|[-*+][ \t]|\$\$)/.test(rest)
      || (slashes === "" && segment.slice(0, match.index).endsWith("$$"))
    ) {
      return true;
    }
  }
  return false;
}

/** 把模型二次转义后残留的字面量 `\n` 还原为换行；调用方需先排除代码片段。 */
function repairEscapedNewlines(segment: string): string {
  if (!segment.includes("\\n")) return segment;
  // 整段呈现转义 Markdown 特征时，后接英文字母的 \n 也视为换行。
  const hasEscapedMarkdownSignal = hasEscapedMarkdownNewlineSignal(segment);
  return segment.replace(/(\\*)\\n/g, (full, slashes: string, offset: number, source: string) => {
    // 前置反斜杠为奇数时，这里是 LaTeX 换行 `\\` 后跟字母 n。
    if (slashes.length % 2 === 1) return full;
    const rest = source.slice(offset + full.length);
    if (ESCAPED_NL_LATEX_CMD_RE.test(rest)) return full;
    const isNewline =
      hasEscapedMarkdownSignal
      // 覆盖连续的字面量 \n（后续以反斜杠开头）、标点、中文与结尾。
      || !/^[a-zA-Z]/.test(rest)
      || (slashes === "" && source.slice(0, offset).endsWith("$$"));
    return isNewline ? `${slashes}\n` : full;
  });
}

function repairMathBody(segment: string): string {
  const isBlock = segment.startsWith("$$");
  let next = segment
    .replace(TAB_LATEX_CMD_RE, "\\t$1")
    .replace(CR_LATEX_CMD_RE, "\\r$1");
  if (!isBlock) {
    next = next.replace(INLINE_NL_LATEX_CMD_RE, "\\n$1");
  }
  return next;
}

/** 确保块级公式的起止 `$$` 各自独占一行，避免 Obsidian 渲染异常。 */
function ensureStandaloneDisplayDelimiters(segment: string): string {
  return segment.replace(DISPLAY_MATH_RE, (full, inner: string, offset: number, source: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return full;
    const before = offset > 0 ? source[offset - 1] : "";
    const after = source[offset + full.length] ?? "";
    const needLeadNl = offset > 0 && before !== "\n";
    const needTrailNl = after !== "" && after !== "\n" && after !== "\r";
    const lead = needLeadNl ? "\n" : "";
    const trail = needTrailNl ? "\n" : "";
    const normalized = `${lead}$$\n${trimmed}\n$$${trail}`;
    // 已是标准独占行格式则保持原样
    if (full === `$$\n${trimmed}\n$$` && !needLeadNl && !needTrailNl) return full;
    return normalized;
  });
}

/** 收紧 Obsidian MathJax 不渲染的首尾带空格行内公式（跳过 `$$...$$`、货币与含中文片段）。 */
function repairInlineMathPadding(segment: string): string {
  if (!segment.includes("$")) return segment;
  return segment.replace(/(\$\$[\s\S]*?\$\$)|((?<!\\)\$(?!\$)([^\n$]+?)(?<!\\)\$(?!\$))/g, (full, display: string | undefined, _inline: string | undefined, inner: string | undefined) => {
    if (display || inner === undefined) return full;
    if (!/^[ \t]|[ \t]$/.test(inner)) return full;
    const trimmed = inner.trim();
    if (!trimmed || /^\d/.test(trimmed) || /[\u4e00-\u9fff]/.test(trimmed) || !/[\\_^=<>]/.test(trimmed)) {
      return full;
    }
    return `$${trimmed}$`;
  });
}

function repairPlainSegment(segment: string): string {
  let next = repairControlCharEscapes(segment);
  next = repairEscapedNewlines(next);

  next = next.replace(BLOCK_BRACKET_MATH_RE, (full, prefix: string, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed || trimmed.includes("\\[") || !MATH_SIGNAL_RE.test(trimmed)) return full;
    const leadingBreak = prefix === "" || prefix.endsWith("\n") ? prefix : `${prefix}\n`;
    return `${leadingBreak}$$\n${trimmed}\n$$`;
  });

  next = next.replace(INLINE_PAREN_MATH_RE, (full, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed || trimmed.includes("\\(") || trimmed.includes("\\)")) return full;
    return `$${trimmed}$`;
  });

  next = next.replace(MATH_SEGMENT_RE, (mathSegment) => repairMathBody(mathSegment));
  next = repairInlineMathPadding(next);
  next = ensureStandaloneDisplayDelimiters(next);
  return next;
}

/** 静默修复文本中的 LaTeX 控制字符损坏与非标准定界符，严格跳过代码块与行内代码。 */
export function repairLatexText(input: string): { text: string; repaired: boolean } {
  if (!input) return { text: input, repaired: false };
  if (
    !input.includes("\f")
    && !input.includes("\x08")
    && !input.includes("\\(")
    && !input.includes("\\[")
    && !input.includes("$")
    && !input.includes("\\n")
  ) {
    return { text: input, repaired: false };
  }

  let output = "";
  let lastIndex = 0;
  CODE_SEGMENT_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = CODE_SEGMENT_RE.exec(input)) !== null) {
    const matchStart = match.index;
    if (matchStart > lastIndex) {
      output += repairPlainSegment(input.slice(lastIndex, matchStart));
    }
    output += match[0];
    lastIndex = matchStart + match[0].length;
  }

  if (lastIndex < input.length) {
    output += repairPlainSegment(input.slice(lastIndex));
  }

  return { text: output, repaired: output !== input };
}

const SKIP_JSON_KEYS = new Set(["stage", "url", "cruid", "type", "status", "source"]);

function mapJsonStrings<T>(value: T, mapper: (text: string, key?: string) => string, key?: string): T {
  if (typeof value === "string") return mapper(value, key) as T;
  if (Array.isArray(value)) return value.map((item) => mapJsonStrings(item, mapper, key)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = mapJsonStrings(v, mapper, k);
    }
    return out as T;
  }
  return value;
}

/** 递归修复 JSON 结果字符串字段中的常见 LaTeX 损坏。 */
export function repairLatexInJsonValue<T>(value: T): { value: T; repairedCount: number } {
  let repairedCount = 0;
  const repaired = mapJsonStrings(value, (text, key) => {
    if (key && SKIP_JSON_KEYS.has(key)) return text;
    const result = repairLatexText(text);
    if (result.repaired) repairedCount += 1;
    return result.text;
  });
  return { value: repaired, repairedCount };
}

/** 剥离纯 Markdown 文本外层误套的单一 ```markdown / ```md / ``` 围栏。 */
export function unwrapMarkdownCodeFence(input: string): { markdown: string; unwrapped: boolean } {
  const trimmed = input.trim();
  const openMatch = /^(`{3,})[ \t]*(markdown|md)?[ \t]*\r?\n/i.exec(trimmed);
  if (!openMatch) return { markdown: trimmed, unwrapped: false };

  const fence = openMatch[1];
  const closeRe = new RegExp(`\\r?\\n${fence}[ \\t]*$`);
  if (!closeRe.test(trimmed)) return { markdown: trimmed, unwrapped: false };

  const inner = trimmed.slice(openMatch[0].length).replace(closeRe, "").trim();
  if (!inner) return { markdown: trimmed, unwrapped: false };

  let inNestedFence = false;
  for (const line of inner.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith(fence)) {
      const rest = trimmedLine.slice(fence.length).trim();
      if (!inNestedFence) {
        if (!rest) return { markdown: trimmed, unwrapped: false };
        inNestedFence = true;
      } else if (!rest) {
        inNestedFence = false;
      }
    }
  }
  if (inNestedFence) return { markdown: trimmed, unwrapped: false };
  return { markdown: inner, unwrapped: true };
}

// ============================================================================
// 定位引文插入与去重参考来源
// ============================================================================

interface InlineLink {
  start: number;
  end: number;
  url: string;
  destinationStart: number;
  destinationEnd: number;
  hasTracking: boolean;
}

interface TextSpan {
  start: number;
  end: number;
}

function scanInlineMarkdownTargets(
  text: string,
  mask = markdownCodeMask(text),
): { links: InlineLink[]; spans: TextSpan[] } {
  const links: InlineLink[] = [];
  const spans: TextSpan[] = [];
  const opener = /(?<!\\)(!)?\[((?:\\.|[^\]\\\n])*)\]\(/g;
  for (const match of text.matchAll(opener)) {
    const start = match.index;
    const isImage = match[1] === "!";
    if (mask[start]) continue;
    let cursor = start + match[0].length;
    while (text[cursor] === " " || text[cursor] === "\t") cursor++;
    let destination = "";
    let destinationStart = cursor;
    let destinationEnd = cursor;
    if (text[cursor] === "<") {
      const end = text.indexOf(">", ++cursor);
      if (end < 0 || /\n/.test(text.slice(cursor, end))) continue;
      destinationStart = cursor;
      destinationEnd = end;
      destination = text.slice(cursor, end);
      cursor = end + 1;
    } else {
      let depth = 0;
      while (cursor < text.length) {
        const char = text[cursor];
        if (/\s/.test(char) || (char === ")" && depth === 0)) break;
        if (char === "\\" && cursor + 1 < text.length) {
          destination += text[cursor + 1];
          cursor += 2;
          continue;
        }
        if (char === "(") depth++;
        if (char === ")") depth--;
        destination += char;
        cursor++;
      }
      if (depth !== 0) continue;
      destinationEnd = cursor;
    }
    const tail = /^(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?[ \t]*\)/.exec(text.slice(cursor));
    if (!tail) continue;
    const end = cursor + tail[0].length;
    if (!mask[end - 1]) spans.push({ start, end });
    if (isImage) continue;
    const url = normalizeExternalHttpUrl(destination);
    if (url && !mask.subarray(start, end).some(Boolean)) {
      links.push({
        start,
        end,
        url,
        destinationStart,
        destinationEnd,
        hasTracking: [...new URL(destination).searchParams.keys()].some((key) => /^utm_/i.test(key)),
      });
    }
  }
  for (const match of text.matchAll(/(?<!\\)\[\[[^\]\n]+\]\]/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!mask.subarray(start, end).some(Boolean)) spans.push({ start, end });
  }
  return { links, spans };
}

/** 清理行内引文 URL 的 utm_* 追踪参数，并把裸括号网址改写为 `[来源](url)`（跳过代码与已有链接）。 */
export function normalizeCitationLinkUrls(markdown: string): string {
  let output = markdown;
  for (const link of scanInlineMarkdownTargets(markdown).links.reverse()) {
    if (!link.hasTracking) continue;
    output = `${output.slice(0, link.destinationStart)}${link.url}${output.slice(link.destinationEnd)}`;
  }
  if (!output.includes("(http")) return output;

  const codeMask = markdownCodeMask(output);
  const { spans } = scanInlineMarkdownTargets(output, codeMask);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const opener = /\(https?:\/\//g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(output)) !== null) {
    const start = match.index;
    if (codeMask[start]) continue;
    if (start > 0 && output[start - 1] === "]") continue;
    if (spans.some((span) => start >= span.start && start < span.end)) continue;
    let cursor = start + 1;
    let depth = 0;
    while (cursor < output.length) {
      const ch = output[cursor];
      if (/\s/.test(ch) || (ch === ")" && depth === 0)) break;
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      cursor++;
    }
    if (depth !== 0 || output[cursor] !== ")") continue;
    const end = cursor + 1;
    if (codeMask.subarray(start, end).some(Boolean)) continue;
    if (spans.some((span) => end > span.start && start < span.end)) continue;
    const url = normalizeExternalHttpUrl(output.slice(start + 1, cursor));
    if (!url) continue;
    const needSpace = start > 0 && !/[\s(,、，；：（]/.test(output[start - 1]);
    replacements.push({ start, end, text: `${needSpace ? " " : ""}[来源](${url})` });
    opener.lastIndex = end;
  }
  for (const item of replacements.reverse()) {
    output = `${output.slice(0, item.start)}${item.text}${output.slice(item.end)}`;
  }
  return output;
}

function safeInsertionIndex(
  report: string,
  end: number,
  spans: TextSpan[],
  codeMask: Uint8Array,
): number {
  let pos = end;
  let changed = true;
  while (changed) {
    changed = false;
    const enclosing = spans.find((span) => span.start < pos && pos < span.end);
    if (enclosing) {
      pos = enclosing.end;
      changed = true;
      continue;
    }
    if (pos > 0 && pos < report.length && codeMask[pos - 1] && codeMask[pos]) {
      while (pos < report.length && codeMask[pos]) pos++;
      changed = true;
      continue;
    }
    if (pos > 0 && pos < report.length) {
      const prev = report.charCodeAt(pos - 1);
      const next = report.charCodeAt(pos);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        pos++;
        changed = true;
      }
    }
  }
  return pos;
}

/** 生成按 URL 去重后的 Markdown 参考来源列表。 */
export function formatCitationReferenceList(citations?: readonly UrlCitation[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const citation of citations ?? []) {
    const url = normalizeExternalHttpUrl(citation.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const label = (citation.title?.trim() || url).replace(/[\\[\]]/g, "\\$&");
    lines.push(`- [${label}](${url})`);
  }
  return lines.join("\n");
}

/**
 * 将带偏移量的 URL 引文安全插入报告对应主张处，避免切开现有链接、双链、代码块或代理对。
 * 默认只做就地引文插入；`appendReferenceList: true` 时在末尾附加去重后的「参考来源」清单。
 */
export function insertPositionedCitations(
  text: string,
  citations?: readonly UrlCitation[],
  options?: { appendReferenceList?: boolean },
): string {
  const codeMask = markdownCodeMask(text);
  const { links, spans } = scanInlineMarkdownTargets(text, codeMask);
  const insertions: Array<{ insertAt: number; start: number; url: string; label: string }> = [];
  const used = new Set<string>();

  for (const citation of citations ?? []) {
    if (
      !Number.isSafeInteger(citation.startIndex)
      || !Number.isSafeInteger(citation.endIndex)
      || citation.startIndex! < 0
      || citation.endIndex! <= citation.startIndex!
      || citation.endIndex! > text.length
    ) {
      continue;
    }
    const url = normalizeExternalHttpUrl(citation.url);
    if (!url) continue;
    const start = citation.startIndex!;
    const end = citation.endIndex!;
    const insertAt = safeInsertionIndex(text, end, spans, codeMask);
    const key = `${insertAt}:${url}`;
    if (used.has(key)) continue;
    used.add(key);

    const alreadyLinked = links.some(
      (link) =>
        link.url === url
        && (
          (link.start < insertAt && link.end > start)
          || (link.start >= insertAt && /^[ \t]*$/.test(text.slice(insertAt, link.start)))
          || (link.end <= insertAt && /^[ \t]*$/.test(text.slice(link.end, insertAt)))
        ),
    );
    if (alreadyLinked) continue;
    const label = (citation.title?.trim() || url).replace(/[\\[\]]/g, "\\$&");
    insertions.push({ insertAt, start, url, label });
  }

  insertions.sort((a, b) => b.insertAt - a.insertAt || b.start - a.start);
  let output = text;
  for (const item of insertions) {
    output = `${output.slice(0, item.insertAt)} [${item.label}](${item.url})${output.slice(item.insertAt)}`;
  }
  output = normalizeCitationLinkUrls(output);

  if (options?.appendReferenceList && !/^###[ \t]+参考来源\b/m.test(output)) {
    const refs = formatCitationReferenceList(citations);
    if (refs) {
      output = `${output.trimEnd()}\n\n### 参考来源\n${refs}`;
    }
  }
  return output;
}

// ============================================================================
// 结构化笔记 Markdown 渲染（按 STAGE_CATALOG / FIELD_HEADINGS 固定顺序）
// ============================================================================

const STRUCTURAL_LINK_TARGET_TYPES: Readonly<Record<string, CRType>> = {
  sub_domains: "domain",
  issues: "issue",
  sub_issues: "issue",
  theories: "theory",
  sub_theories: "theory",
  entities: "entity",
  mechanisms: "mechanism",
};

const THEORY_STATUS_LABELS: Readonly<Record<string, string>> = {
  mainstream: "主流",
  marginal: "边缘",
  falsified: "证伪",
  contested: "争议",
  unclear: "不明确",
};

const MODULATION_EFFECT_LABELS: Readonly<Record<string, string>> = {
  promotes: "促进",
  inhibits: "抑制",
  regulates: "调节",
};

/** 归一化分类依据用于分组：只剥离常见前后缀与空白标点，不做语义猜测。 */
export function normalizeClassificationBasis(basis: string): string {
  let key = basis.normalize("NFKC").toLowerCase().replace(/[\s:：、，,；;。.]+/g, "");
  key = key.replace(/^(按照|按|依据|根据|以)/, "").replace(/(的)?(划分|分类|标准|依据|维度|角度)$/, "");
  return key || basis;
}

function encodeInternalPath(filePath: string): string {
  return filePath
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

function renderInternalNoteLink(targetPath: string, displayName?: string): string {
  const label = displayName ?? targetPath.replace(/\.md$/i, "");
  if (!/[[\]#^|%]/.test(`${targetPath}${label}`)) {
    const target = displayName === undefined ? targetPath.replace(/\.md$/i, "") : targetPath;
    return displayName === undefined ? `[[${target}]]` : `[[${target}|${label}]]`;
  }
  const escapedLabel = label.replace(/[\\[\]*_`]/g, (c) => `\\${c}`);
  return `[${escapedLabel}](${encodeInternalPath(targetPath)})`;
}

/** 查找与待链接概念同名（仅写法不同）的已有笔记，避免链接到另一种写法的空笔记。 */
export type ExistingNoteResolver = (type: CRType, name: string) => { path: string; name: string } | undefined;

function makeTargetLink(
  name: string,
  fieldName: string,
  directoryScheme?: DirectoryScheme,
  resolveExisting?: ExistingNoteResolver,
): string {
  const targetType = STRUCTURAL_LINK_TARGET_TYPES[fieldName];
  const cleanName = stripConceptNameMarkup(name) || name.trim();
  if (!directoryScheme || !targetType) return renderInternalNoteLink(cleanName);
  const existing = resolveExisting?.(targetType, name) ?? resolveExisting?.(targetType, cleanName);
  if (existing) {
    const target = existing.path.replace(/\.md$/i, "");
    return renderInternalNoteLink(/[[\]#^|%]/.test(`${target}${existing.name}`) ? existing.path : target, existing.name);
  }
  const directory = directoryScheme[targetType].replace(/^\/+|\/+$/g, "");
  const fileName = sanitizeFileName(cleanName);
  const fullPath = normalizePath(directory ? `${directory}/${fileName}.md` : `${fileName}.md`);
  const linkTarget = fullPath.includes("/") ? fullPath.replace(/\.md$/i, "") : fullPath;
  return renderInternalNoteLink(/[[\]#^|%]/.test(`${linkTarget}${cleanName}`) ? fullPath : linkTarget, cleanName);
}

function renderClassificationGroups(
  items: Record<string, unknown>[],
  renderGroup: (group: Record<string, unknown>[]) => string,
): string {
  const groups = new Map<string, { basis: string; items: Record<string, unknown>[] }>();
  const unlabeled: Record<string, unknown>[] = [];
  for (const item of items) {
    const basis = typeof item.classification_basis === "string"
      ? item.classification_basis.replace(/[\r\n]+/g, " ").trim().replace(/^#+\s*/, "")
      : "";
    if (!basis) {
      unlabeled.push(item);
      continue;
    }
    const key = normalizeClassificationBasis(basis);
    const group = groups.get(key) ?? { basis, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  // 缺依据的条目平铺在前，不虚构占位标题。
  const blocks = unlabeled.length > 0 ? [renderGroup(unlabeled)] : [];
  for (const { basis, items: group } of groups.values()) {
    blocks.push(`### ${basis}\n\n${renderGroup(group)}`);
  }
  return blocks.join("\n\n");
}

function renderObject(obj: Record<string, unknown>, fieldName: string): string {
  if (fieldName === "composition") {
    const hasParts = Array.isArray(obj.has_parts)
      ? obj.has_parts.map((part) => String(part).trim()).filter(Boolean)
      : [];
    const partOf = String(obj.part_of ?? "").trim();
    return `- **组成部分**：${hasParts.length > 0 ? hasParts.join("、") : "未提供"}\n- **所属系统**：${partOf || "未提供"}`;
  }
  if (fieldName === "classification") {
    return `- **属**：${String(obj.genus ?? "")}\n- **种差**：${String(obj.differentia ?? "")}`;
  }
  return Object.entries(obj)
    .map(([k, v]) => `- **${k}**：${String(v)}`)
    .join("\n");
}

function renderProjectedItems(
  items: Record<string, unknown>[],
  fieldName: string,
  link: (name: string) => string,
): string {
  switch (fieldName) {
    case "sub_domains":
    case "issues":
    case "sub_issues":
    case "sub_theories":
      return items.map((item) => `- ${link(String(item.name ?? ""))}：${String(item.description ?? "")}`).join("\n");
    case "states":
      return items.map((item) => `- **${String(item.name ?? "")}**：${String(item.description ?? "")}`).join("\n");
    case "stakeholder_perspectives":
      return items.map((item) => `- **${String(item.stakeholder ?? "")}**：${String(item.perspective ?? "")}`).join("\n");
    case "theories":
      return items
        .map((item) => {
          const status = String(item.status ?? "");
          return `- ${link(String(item.name ?? ""))} (${THEORY_STATUS_LABELS[status] ?? status})：${String(item.brief ?? "")}`;
        })
        .join("\n");
    case "axioms":
      return items
        // 陈述常是整句，放进标题会撑成大段标题。
        .map((item, idx) => {
          const lines = [`### 前提 ${idx + 1}`];
          const statement = String(item.statement ?? "").trim();
          const justification = String(item.justification ?? "").trim();
          if (statement) lines.push(`- **陈述**：${statement}`);
          if (justification) lines.push(`- **理由**：${justification}`);
          return lines.join("\n");
        })
        .join("\n\n");
    case "entities":
      return items
        .map((item) => `- ${link(String(item.name ?? ""))}\n  - **角色**：${String(item.role ?? "")}\n  - **属性**：${String(item.attributes ?? "")}`)
        .join("\n");
    case "mechanisms":
      return items
        .map((item) => `- ${link(String(item.name ?? ""))}\n  - **过程**：${String(item.process ?? "")}\n  - **功能**：${String(item.function ?? "")}`)
        .join("\n");
    case "properties":
      return items
        .map((item) => `- **${String(item.name ?? "")}** (${String(item.type ?? "")})：${String(item.description ?? "")}`)
        .join("\n");
    case "operates_on":
      return items.map((item) => `- ${String(item.role ?? "")}：${String(item.entity ?? "")}`).join("\n");
    case "causal_chain":
      return items
        // interaction 常是整句的反馈、时滞说明，放进标题会撑成大段标题。
        .map((item) => {
          const notes = [item.description, item.interaction].map((v) => String(v ?? "").trim()).filter(Boolean);
          return [`### 步骤 ${String(item.step ?? "")}`, ...notes.map((note) => `- ${note}`)].join("\n");
        })
        .join("\n\n");
    case "modulation":
      return items
        .map((item) => {
          const effect = String(item.effect ?? "");
          return `- **${String(item.factor ?? "")}** (${MODULATION_EFFECT_LABELS[effect] ?? effect})：${String(item.mechanism ?? "")}`;
        })
        .join("\n");
    default:
      return items
        .map((item, idx) => {
          const entries = Object.entries(item)
            .map(([k, v]) => `  - **${k}**：${String(v)}`)
            .join("\n");
          return `- 项目 ${idx + 1}\n${entries}`;
        })
        .join("\n");
  }
}

function renderFieldValue(
  value: unknown,
  fieldName: string,
  directoryScheme?: DirectoryScheme,
  resolveExisting?: ExistingNoteResolver,
): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    if (typeof value[0] === "object" && value[0] !== null) {
      const items = value as Record<string, unknown>[];
      if (fieldName === "classification") {
        return renderClassificationGroups(items, (group) => group.map((item) => renderObject(item, fieldName)).join("\n\n"));
      }
      const link = (name: string) => makeTargetLink(name, fieldName, directoryScheme, resolveExisting);
      if (
        ["sub_domains", "sub_issues", "sub_theories"].includes(fieldName)
        && items.some((item) => typeof item.classification_basis === "string" && item.classification_basis.trim())
      ) {
        return renderClassificationGroups(items, (group) => renderProjectedItems(group, fieldName, link));
      }
      return renderProjectedItems(items, fieldName, link);
    }
    return value.map((item) => `- ${String(item)}`).join("\n");
  }
  if (value && typeof value === "object") {
    return renderObject(value as Record<string, unknown>, fieldName);
  }
  return String(value ?? "");
}

/** 仅渲染各写作阶段聚合后的二级标题正文（按 STAGE_CATALOG 固定顺序）。 */
export function renderStructuredFields(options: {
  type: CRType;
  fields: Record<string, unknown>;
  directoryScheme?: DirectoryScheme;
  resolveExisting?: ExistingNoteResolver;
}): string {
  const lines: string[] = [];
  for (const stage of getWriteStages(options.type)) {
    for (const field of stage.fields) {
      if (!Object.hasOwn(options.fields, field) || options.fields[field] === undefined) continue;
      const heading = FIELD_HEADINGS[field] ?? field;
      const rendered = renderFieldValue(options.fields[field], field, options.directoryScheme, options.resolveExisting);
      // 无内容的章节整体省略，避免空标题。
      if (rendered.trim() === "") continue;
      lines.push(`## ${heading}`);
      lines.push(rendered);
      lines.push("");
    }
  }
  return normalizeCitationLinkUrls(repairLatexText(lines.join("\n").trimEnd()).text);
}

/** 渲染完整笔记正文：`# <name>` + 按固定顺序排列的 `## <heading>` 章节。 */
export function renderNoteMarkdown(options: {
  name: string;
  type: CRType;
  fields: Record<string, unknown>;
  directoryScheme?: DirectoryScheme;
}): string {
  const structured = renderStructuredFields(options);
  return structured ? `# ${options.name}\n\n${structured}` : `# ${options.name}`;
}
