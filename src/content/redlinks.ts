/**
 * 未建红链扫描器：仅读取 `app.metadataCache.unresolvedLinks`，不读取任何笔记正文。
 */

import { normalizePath, type App } from "obsidian";
import { CR_TYPES } from "../shared/types";
import type { ConceptName, CRType, DirectoryScheme, RedlinkCandidate } from "../shared/types";
import { conceptNameKey } from "../shared/utils";

export interface RedlinkScanResult {
  totalCount: number;
  items: RedlinkCandidate[];
}

export interface RedlinkScanMapInput {
  unresolvedLinks: Record<string, Record<string, number>>;
  directoryScheme: DirectoryScheme;
  fileExists: (path: string) => boolean;
  limit?: number;
}

interface ParsedLinkTarget {
  title: string;
  path?: string;
  types: CRType[];
}

interface Tally {
  target: ParsedLinkTarget;
  sources: Map<string, number>;
}

const DEFAULT_REDLINK_LIMIT = 50;
const MAX_TITLE_LENGTH = 240;
const HAN_RE = /\p{Script=Han}/u;
const ILLEGAL_FILENAME_CHAR_RE = /[\\/:*?"<>|]/;
const ATTACHMENT_RE = /\.(?:png|jpe?g|gif|bmp|svg|webp|avif|pdf|mp3|wav|m4a|ogg|flac|3gp|mp4|webm|mkv|mov|ogv|canvas|base|csv|json|txt|html?|docx?|xlsx?|pptx?|zip)$/i;

/** 仅用于裸名称类型推断；顺序即优先级，「学说」须先于「学」。 */
const TYPE_SUFFIXES: ReadonlyArray<[CRType, RegExp]> = [
  ["issue", /(?:问题|难题|悖论|争议|之争|困境)$/],
  ["theory", /(?:理论|学说|定理|定律|原理|假说|模型|诠释|主义|论)$/],
  ["mechanism", /(?:机制|机理|效应|过程|反应|作用|循环|通路)$/],
  ["domain", /(?:学|工程|技术)$/],
];

/** 拆分「中文名 (English Name)」，支持英文名内部嵌套括号。 */
export function splitStandardName(title: string): ConceptName | null {
  if (!/[)）]$/.test(title)) return null;
  let depth = 0;
  for (let i = title.length - 1; i > 0; i--) {
    if (/[)）]/.test(title[i])) depth++;
    else if (/[(（]/.test(title[i]) && --depth === 0) {
      const chinese = title.slice(0, i).trim();
      const english = title.slice(i + 1, -1).trim();
      return HAN_RE.test(chinese) && /[A-Za-z]/.test(english) && !HAN_RE.test(english)
        ? { chinese, english }
        : null;
    }
  }
  return null;
}

function directoryOf(type: CRType, scheme: DirectoryScheme): string {
  return scheme[type].replace(/^\/+|\/+$/g, "");
}

function isUsableSegment(segment: string): boolean {
  return (
    segment.length > 0
    && segment.length <= MAX_TITLE_LENGTH
    && !/^\.|^\s|[.\s]$|\{\{|\p{Cc}/u.test(segment)
    && !ILLEGAL_FILENAME_CHAR_RE.test(segment)
  );
}

function parseLinkTarget(link: string, scheme: DirectoryScheme): ParsedLinkTarget | null {
  const cleaned = link.split(/[#|]/, 1)[0].trim().replace(/^\/+/, "").replace(/\.md$/i, "");
  const segments = cleaned.split("/");
  const title = segments[segments.length - 1];
  if (!segments.every(isUsableSegment) || ATTACHMENT_RE.test(title)) return null;

  if (segments.length === 1) {
    return splitStandardName(title) ? { title, types: [...CR_TYPES] } : null;
  }

  const dirs = CR_TYPES.map((type) => ({ type, directory: directoryOf(type, scheme) })).filter((d) => d.directory);
  const containing = dirs.filter((d) => cleaned.startsWith(`${d.directory}/`));
  if (containing.length > 0) {
    const deepest = Math.max(...containing.map((d) => d.directory.length));
    return {
      title,
      path: `${cleaned}.md`,
      types: containing.filter((d) => d.directory.length === deepest).map((d) => d.type),
    };
  }

  // 补全省略了上层前缀的相对路径（如 `1-领域/光学` -> `C-知识库/1-领域/光学.md`）
  const parent = segments.slice(0, -1).join("/");
  const partial = dirs.filter((d) => d.directory.endsWith(`/${parent}`));
  if (partial.length === 0 || partial.some((d) => d.directory !== partial[0].directory)) return null;
  return {
    title,
    path: `${partial[0].directory}/${title}.md`,
    types: partial.map((d) => d.type),
  };
}

function inferType(name: ConceptName, allowed: readonly CRType[]): CRType {
  const matched = TYPE_SUFFIXES.find(([type, re]) => allowed.includes(type) && re.test(name.chinese))?.[0];
  return matched ?? (allowed.includes("entity") ? "entity" : allowed[0]);
}

function countRefs(tally: Tally): number {
  let total = 0;
  for (const count of tally.sources.values()) total += count;
  return total;
}

function addRef(tally: Tally, source: string, count: number): void {
  tally.sources.set(source, (tally.sources.get(source) ?? 0) + count);
}

/**
 * 纯函数红链扫描：
 * - 显式路径按最深 `DirectoryScheme` 目录锁定类型；
 * - 补全相对子路径；
 * - 裸 `中文 (English)` 名称按后缀启发式推断类型（`typeLocked: false`）；
 * - 合并指向同一目标的重复表达；
 * - 过滤附件、模板占位符、隐藏路径、非法文件名与已存在文件；
 * - 按引用次数降序返回前 `limit`（默认 50）条。
 */
export function scanRedlinksFromMap(input: RedlinkScanMapInput): RedlinkScanResult {
  const { unresolvedLinks, directoryScheme, fileExists, limit = DEFAULT_REDLINK_LIMIT } = input;
  const parsedCache = new Map<string, ParsedLinkTarget | null>();
  const byPath = new Map<string, Tally>();
  const byTitle = new Map<string, Tally>();

  for (const [source, links] of Object.entries(unresolvedLinks)) {
    for (const [link, count] of Object.entries(links)) {
      if (!Number.isFinite(count) || count <= 0) continue;
      let target = parsedCache.get(link);
      if (target === undefined) {
        target = parseLinkTarget(link, directoryScheme);
        parsedCache.set(link, target);
      }
      if (!target) continue;
      const group = target.path ? byPath : byTitle;
      const key = (target.path ?? target.title).toLowerCase();
      let tally = group.get(key);
      if (!tally) {
        tally = { target, sources: new Map() };
        group.set(key, tally);
      }
      addRef(tally, source, count);
    }
  }

  // 裸名称并入已写明目录的同名红链（引用次数高的显式路径优先承接）
  const explicit = [...byPath.values()].sort((a, b) => countRefs(b) - countRefs(a));
  const explicitByTitle = new Map<string, Tally>();
  for (const tally of explicit) {
    const key = tally.target.title.toLowerCase();
    if (!explicitByTitle.has(key)) explicitByTitle.set(key, tally);
  }

  const merged = [...explicit];
  for (const [key, bare] of byTitle) {
    const owner = explicitByTitle.get(key);
    if (owner) {
      for (const [source, count] of bare.sources) addRef(owner, source, count);
    } else {
      merged.push(bare);
    }
  }

  const all: RedlinkCandidate[] = [];
  for (const tally of merged) {
    const { title, path, types } = tally.target;
    const name = splitStandardName(title) ?? (HAN_RE.test(title) ? { chinese: title, english: "" } : { chinese: "", english: title });
    const inferredType = types.length === 1 ? types[0] : inferType(name, types);
    const typeLocked = types.length === 1;
    const directory = directoryOf(inferredType, directoryScheme);
    const targetPath = normalizePath(path ?? (directory ? `${directory}/${title}.md` : `${title}.md`));
    if (fileExists(targetPath)) continue;

    all.push({
      id: targetPath.toLowerCase(),
      targetPath,
      displayName: title,
      inferredType,
      typeLocked,
      referenceCount: countRefs(tally),
      sources: [...tally.sources]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .map(([source]) => source),
    });
  }

  // 同类型下英文规范名一致（长度 >= 4，避开短缩写误合并）的异译名红链归并到引用次数最多的一条。
  all.sort(
    (a, b) =>
      b.referenceCount - a.referenceCount
      || Number(b.typeLocked) - Number(a.typeLocked)
      || (a.targetPath < b.targetPath ? -1 : 1),
  );
  const deduped: RedlinkCandidate[] = [];
  const byEnglishKey = new Map<string, RedlinkCandidate>();
  for (const item of all) {
    const parsed = splitStandardName(item.displayName);
    const enKey = parsed ? conceptNameKey(parsed.english) : "";
    const groupKey = enKey.length >= 4 ? `${item.inferredType}::${enKey}` : "";
    const owner = groupKey ? byEnglishKey.get(groupKey) : undefined;
    if (!owner) {
      if (groupKey) byEnglishKey.set(groupKey, item);
      deduped.push(item);
      continue;
    }
    owner.referenceCount += item.referenceCount;
    const sourceSet = new Set(owner.sources);
    for (const src of item.sources) {
      if (!sourceSet.has(src)) {
        sourceSet.add(src);
        owner.sources.push(src);
      }
    }
    const variants = owner.variantTargets ?? [];
    if (!variants.includes(item.targetPath)) variants.push(item.targetPath);
    owner.variantTargets = variants;
  }

  deduped.sort((a, b) => b.referenceCount - a.referenceCount || (a.targetPath < b.targetPath ? -1 : 1));
  return {
    totalCount: deduped.length,
    items: deduped.slice(0, Math.max(0, limit)),
  };
}

/** 从 Obsidian `metadataCache.unresolvedLinks` 扫描未建红链（零磁盘读）。 */
export function scanRedlinks(
  app: App,
  directoryScheme: DirectoryScheme,
  limit = DEFAULT_REDLINK_LIMIT,
): RedlinkScanResult {
  const unresolvedLinks = (app.metadataCache?.unresolvedLinks ?? {}) as Record<string, Record<string, number>>;
  return scanRedlinksFromMap({
    unresolvedLinks,
    directoryScheme,
    fileExists: (filePath) => Boolean(app.vault.getAbstractFileByPath(normalizePath(filePath))),
    limit,
  });
}
