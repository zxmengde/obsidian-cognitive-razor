/**
 * 未建红链：笔记中已引用、尚未创建的知识节点。
 *
 * 只读 Obsidian 已解析好的 `metadataCache.unresolvedLinks`，不读取任何笔记正文。
 */

import { confirmConcept } from "../domain/concept";
import { CR_TYPES, err, ok, type ConceptName, type ConfirmedConcept, type CRType, type DirectoryScheme, type Result } from "../types";
import { hasIllegalFileNameChars } from "./naming-utils";

export interface RedlinkCandidate {
  /** 链接中的节点名；创建时原样用作文件名，否则已有链接仍会断开。 */
  title: string;
  name: ConceptName;
  targetType: CRType;
  /** 链接目录已唯一确定类型；否则类型只是按名称推断的初始值，可由用户更改。 */
  typeFixed: boolean;
  /** 链接写明目录时的目标文件；裸名称没有，按类型目录生成。 */
  linkedPath?: string;
  references: number;
  /** 来源笔记路径，引用次数多的在前。 */
  sources: string[];
}

export interface RedlinkScanInput {
  /** 来源笔记路径 → 链接路径 → 次数。 */
  unresolvedLinks: Record<string, Record<string, number>>;
  directoryScheme: DirectoryScheme;
  fileExists: (path: string) => boolean;
}

interface LinkTarget {
  title: string;
  /** 库内文件路径；裸名称没有路径。 */
  path?: string;
  types: CRType[];
}

const MAX_TITLE_LENGTH = 240;
const HAN = /\p{Script=Han}/u;
const ATTACHMENT = /\.(?:png|jpe?g|gif|bmp|svg|webp|avif|pdf|mp3|wav|m4a|ogg|flac|3gp|mp4|webm|mkv|mov|ogv|canvas|base|csv|json|txt|html?|docx?|xlsx?|pptx?|zip)$/i;

/** 名称后缀只用于没有目录信息的链接；顺序即优先级，「学说」须先于「学」。 */
const TYPE_SUFFIXES: ReadonlyArray<[CRType, RegExp]> = [
  ["issue", /(?:问题|难题|悖论|争议|之争|困境)$/],
  ["theory", /(?:理论|学说|定理|定律|原理|假说|模型|诠释|主义|论)$/],
  ["mechanism", /(?:机制|机理|效应|过程|反应|作用|循环|通路)$/],
  ["domain", /(?:学|工程|技术)$/],
];

/** 拆分「中文名 (English Name)」；取末尾成对的括号，英文名内可再含括号。 */
export function splitStandardName(title: string): ConceptName | null {
  if (!/[)）]$/.test(title)) return null;
  let depth = 0;
  for (let index = title.length - 1; index > 0; index--) {
    if (/[)）]/.test(title[index])) depth++;
    else if (/[(（]/.test(title[index]) && --depth === 0) {
      const chinese = title.slice(0, index).trim();
      const english = title.slice(index + 1, -1).trim();
      return HAN.test(chinese) && /[A-Za-z]/.test(english) && !HAN.test(english) ? { chinese, english } : null;
    }
  }
  return null;
}

function directoryOf(type: CRType, scheme: DirectoryScheme): string {
  return scheme[type].replace(/^\/+|\/+$/g, "");
}

function isUsableSegment(segment: string): boolean {
  // 「{{」是模板占位符；以点开头是隐藏路径；以点或空格结尾的名称 Windows 无法保存。
  return segment.length > 0 && segment.length <= MAX_TITLE_LENGTH && !/^\.|^\s|[.\s]$|\{\{|\p{Cc}/u.test(segment) && !hasIllegalFileNameChars(segment);
}

function parseTarget(link: string, scheme: DirectoryScheme): LinkTarget | null {
  const path = link.split(/[#|]/, 1)[0].trim().replace(/^\/+/, "").replace(/\.md$/i, "");
  const segments = path.split("/");
  const title = segments[segments.length - 1];
  if (!segments.every(isUsableSegment) || ATTACHMENT.test(title)) return null;
  if (segments.length === 1) return splitStandardName(title) ? { title, types: [...CR_TYPES] } : null;

  const directories = CR_TYPES.map((type) => ({ type, directory: directoryOf(type, scheme) })).filter((item) => item.directory);
  const containing = directories.filter((item) => path.startsWith(`${item.directory}/`));
  if (containing.length > 0) {
    // 目录可以嵌套，最深的一层才是链接所指的类型；多个类型也可能共用一个目录。
    const deepest = Math.max(...containing.map((item) => item.directory.length));
    return { title, path: `${path}.md`, types: containing.filter((item) => item.directory.length === deepest).map((item) => item.type) };
  }
  // Obsidian 允许省略上层目录：`1-领域/光学` 与 `C-知识库/1-领域/光学` 指向同一笔记。
  const parent = segments.slice(0, -1).join("/");
  const partial = directories.filter((item) => item.directory.endsWith(`/${parent}`));
  if (partial.length === 0 || partial.some((item) => item.directory !== partial[0].directory)) return null;
  return { title, path: `${partial[0].directory}/${title}.md`, types: partial.map((item) => item.type) };
}

function inferType(name: ConceptName, allowed: readonly CRType[]): CRType {
  const matched = TYPE_SUFFIXES.find(([type, suffix]) => allowed.includes(type) && suffix.test(name.chinese))?.[0];
  return matched ?? (allowed.includes("entity") ? "entity" : allowed[0]);
}

function targetPathOf({ title, linkedPath, targetType }: Pick<RedlinkCandidate, "title" | "linkedPath" | "targetType">, scheme: DirectoryScheme): string {
  const directory = directoryOf(targetType, scheme);
  return linkedPath ?? `${directory ? `${directory}/` : ""}${title}.md`;
}

interface Tally {
  target: LinkTarget;
  sources: Map<string, number>;
}

function addReferences(tally: Tally, source: string, count: number): void {
  tally.sources.set(source, (tally.sources.get(source) ?? 0) + count);
}

function countReferences(tally: Tally): number {
  let total = 0;
  for (const count of tally.sources.values()) total += count;
  return total;
}

/** 扫描未建红链，按引用次数降序返回。 */
export function scanRedlinks({ unresolvedLinks, directoryScheme, fileExists }: RedlinkScanInput): RedlinkCandidate[] {
  // 同一链接会出现在许多笔记里，只解析一次。
  const parsed = new Map<string, LinkTarget | null>();
  const byPath = new Map<string, Tally>();
  const byTitle = new Map<string, Tally>();
  for (const [source, links] of Object.entries(unresolvedLinks)) {
    for (const [link, count] of Object.entries(links)) {
      let target = parsed.get(link);
      if (target === undefined) parsed.set(link, target = parseTarget(link, directoryScheme));
      if (!target) continue;
      const group = target.path ? byPath : byTitle;
      const key = (target.path ?? target.title).toLowerCase();
      let tally = group.get(key);
      if (!tally) group.set(key, tally = { target, sources: new Map() });
      addReferences(tally, source, count);
    }
  }

  // 裸名称在任一同名笔记建好后就会解析，引用并入已写明目录的同名红链。
  const linked = [...byPath.values()].sort((a, b) => countReferences(b) - countReferences(a));
  const linkedByTitle = new Map<string, Tally>();
  for (const tally of linked) {
    const key = tally.target.title.toLowerCase();
    if (!linkedByTitle.has(key)) linkedByTitle.set(key, tally);
  }
  const tallies = [...linked];
  for (const [key, bare] of byTitle) {
    const owner = linkedByTitle.get(key);
    if (owner) for (const [source, count] of bare.sources) addReferences(owner, source, count);
    else tallies.push(bare);
  }

  const candidates: RedlinkCandidate[] = [];
  for (const tally of tallies) {
    const { title, path, types } = tally.target;
    const name = splitStandardName(title) ?? (HAN.test(title) ? { chinese: title, english: "" } : { chinese: "", english: title });
    const targetType = types.length === 1 ? types[0] : inferType(name, types);
    if (fileExists(targetPathOf({ title, linkedPath: path, targetType }, directoryScheme))) continue;
    candidates.push({
      title,
      name,
      targetType,
      typeFixed: types.length === 1,
      ...(path ? { linkedPath: path } : {}),
      references: countReferences(tally),
      sources: [...tally.sources].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([source]) => source),
    });
  }
  return candidates.sort((a, b) => b.references - a.references || (a.title < b.title ? -1 : 1));
}

export interface RedlinkCreateResult {
  started: number;
  failed: Array<{ name: string; message: string }>;
}

/** 逐条进入与手动新建相同的创建流程；单条失败不影响其余，全部失败时返回首个原因。 */
export async function createRedlinkNotes(
  candidates: readonly RedlinkCandidate[],
  directoryScheme: DirectoryScheme,
  confirmCreate: (concept: ConfirmedConcept, options: { targetPathOverride: string }) => Promise<Result<string>>,
): Promise<Result<RedlinkCreateResult>> {
  if (candidates.length === 0) return err("E101_INVALID_INPUT", "请至少选择一个红链");
  const failed: RedlinkCreateResult["failed"] = [];
  let started = 0;
  let firstError: { code: string; message: string } | undefined;
  for (const [index, candidate] of candidates.entries()) {
    const { title, name, targetType } = candidate;
    const concept = confirmConcept({ type: targetType, name, source: "redlink" });
    const result = concept.ok
      ? await confirmCreate(concept.value, { targetPathOverride: targetPathOf(candidate, directoryScheme) })
      : concept;
    if (result.ok) {
      started++;
      continue;
    }
    firstError ??= result.error;
    failed.push({ name: title, message: result.error.message });
    // 服务未配置、模板缺失或插件正在关闭时，其余条目必然同样失败。
    if (/^E(?:401|404|310)_/.test(result.error.code)) {
      for (const rest of candidates.slice(index + 1)) failed.push({ name: rest.title, message: result.error.message });
      break;
    }
  }
  return started === 0 && firstError ? err(firstError.code, firstError.message, { failed }) : ok({ started, failed });
}
