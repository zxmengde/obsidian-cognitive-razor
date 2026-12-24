import type { App } from "obsidian";
import { parseInternalNoteLink } from "../utils/note-links";
import type { CruidCache } from "./cruid-cache";

/** 沿 frontmatter 的 parents 逐级向上，返回全部上位节点的 cruid（纯内存读取，不含自身）。 */
export function collectAncestorIds(
  app: App,
  cruidCache: Pick<CruidCache, "getFile" | "getCruidByPath">,
  nodeId: string,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  const queue = [nodeId];
  for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
    const file = cruidCache.getFile(current);
    const parents: unknown = file ? app.metadataCache.getFileCache(file)?.frontmatter?.parents : undefined;
    if (!file || !parents) continue;
    for (const parent of (Array.isArray(parents) ? parents : [parents]) as unknown[]) {
      const target = typeof parent === "string" ? parseInternalNoteLink(parent.trim())?.target : undefined;
      const parentFile = target ? app.metadataCache.getFirstLinkpathDest(target, file.path) : null;
      const parentId = parentFile ? cruidCache.getCruidByPath(parentFile.path) : null;
      // 用户可能写出互为父项的环，已访问的节点不再展开。
      if (!parentId || parentId === nodeId || ancestors.has(parentId)) continue;
      ancestors.add(parentId);
      queue.push(parentId);
    }
  }
  return ancestors;
}
