/**
 * 写作前轻量库内上下文构造器（零全库磁盘 I/O、防提示词污染、缓存前缀友好）。
 *
 * 仅在 write 首阶段（core）注入：
 * 1. 直属父节点的「定义 / 边界」精炼摘录（防与父节点重复展开、承接口径）；
 * 2. 同类型目录下已有知识节点规范名清单（统一链接与命名口径）。
 */

import type { App, TFile } from "obsidian";
import type { ConfirmedConcept, PluginSettings } from "../types";
import { escapePromptSlotValue } from "./prompt-hygiene";
import { formatStandardName } from "./naming-utils";
import { extractEditableBody } from "./verify-fix-patch";
import { parseInternalNoteLink } from "../utils/note-links";

const MAX_PARENT_NOTES = 2;
const MAX_PARENT_EXCERPT_CHARS = 550;
const MAX_EXISTING_NAMES = 60;

/** 按二级标题切分正文（换行已统一为 \n）；同名标题取第一个。 */
function readSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const section of body.split(/^##[ \t]+/m).slice(1)) {
    const lineEnd = section.indexOf("\n");
    const heading = (lineEnd < 0 ? section : section.slice(0, lineEnd)).trim();
    if (!sections.has(heading)) sections.set(heading, lineEnd < 0 ? "" : section.slice(lineEnd).trim());
  }
  return sections;
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** 从剥离 frontmatter 与核查报告后的正文中提取「定义」与「边界」精炼摘录。 */
export function extractParentSummaryExcerpt(content: string, maxChars = MAX_PARENT_EXCERPT_CHARS): string {
  const { editableBody } = extractEditableBody(content);
  const body = editableBody.replace(/^#[ \t]+.+$/m, "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const sections = readSections(body);
  const definition = sections.get("定义") ?? "";
  // 边界在议题与理论中分别记为「边界条件」「局限性」。
  const boundary = sections.get("边界") ?? sections.get("边界条件") ?? sections.get("局限性") ?? "";
  if (!definition && !boundary) return clip(body, maxChars);
  // 两节共用篇幅：定义过长时仍为边界留出一半。
  const definitionBudget = Math.max(Math.floor(maxChars / 2), maxChars - boundary.length);
  const definitionExcerpt = clip(definition, definitionBudget);
  const boundaryExcerpt = clip(boundary, maxChars - definitionExcerpt.length);
  return [
    definitionExcerpt ? `【定义】${definitionExcerpt}` : "",
    boundaryExcerpt ? `【边界】${boundaryExcerpt}` : "",
  ].filter(Boolean).join("\n");
}

export interface VaultContextDeps {
  app: App;
  getDirectoryScheme: () => PluginSettings["directoryScheme"];
  listCachedFiles: () => TFile[];
}

/**
 * 构造紧凑的 <vault_context> 数据块；若无可用父节点或同类型既有节点，返回空字符串。
 */
export async function buildWriteVaultContext(
  concept: ConfirmedConcept,
  deps: VaultContextDeps,
): Promise<string> {
  const sections: string[] = [];

  // 1. 直属父节点精炼摘录（仅按需读取 1–2 个父文件）
  const parentExcerpts: string[] = [];
  const seenParentPaths = new Set<string>();
  for (const rawParent of concept.parents) {
    if (parentExcerpts.length >= MAX_PARENT_NOTES) break;
    const linkTarget = parseInternalNoteLink(rawParent.trim())?.target;
    const file = linkTarget ? deps.app.metadataCache.getFirstLinkpathDest(linkTarget, "") : null;
    if (!file || seenParentPaths.has(file.path)) continue;
    seenParentPaths.add(file.path);
    try {
      const content = await deps.app.vault.cachedRead(file);
      const excerpt = extractParentSummaryExcerpt(content);
      if (excerpt) {
        parentExcerpts.push(`- ${escapePromptSlotValue(file.basename)}：\n${escapePromptSlotValue(excerpt)}`);
      }
    } catch {
      // 父节点不可读时静默跳过，不阻塞写作
    }
  }
  if (parentExcerpts.length > 0) {
    sections.push(`直属父节点口径（请承接范围并避免重复展开）：\n${parentExcerpts.join("\n")}`);
  }

  // 2. 同类型已有知识节点规范名（纯内存读取，按码位排序，结果与系统语言无关）
  const dir = deps.getDirectoryScheme()[concept.type]?.replace(/\/+$/, "");
  const selfNames = [formatStandardName(concept.name), concept.name.chinese.trim()];
  if (dir) {
    const prefix = `${dir}/`;
    const names = deps.listCachedFiles()
      .filter((file) => file.path.startsWith(prefix) && !selfNames.includes(file.basename))
      .map((file) => file.basename)
      .sort()
      .slice(0, MAX_EXISTING_NAMES);
    if (names.length > 0) {
      sections.push(`同类型已有节点（引用时优先沿用既有规范名）：${names.map(escapePromptSlotValue).join("、")}`);
    }
  }

  if (sections.length === 0) return "";
  return `<vault_context>\n${sections.join("\n\n")}\n</vault_context>`;
}
