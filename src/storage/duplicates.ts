/**
 * 重复概念候选存储（100% 兼容 v1 duplicate-pairs.json 格式）
 * - 使用字典序规范化 pair ID：min(a,b)--max(a,b)。
 * - 读取待处理候选时动态沿 frontmatter parents 排除直系与隔代上下级关系，不删除底层记录。
 * - 刷新单节点相似对时保留既有 dismissed 状态。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { App } from "obsidian";
import { CR_TYPES } from "../shared/types";
import type {
  CRType,
  DuplicatePair,
  DuplicatePairsStore,
  IDuplicateStore,
  ILogger,
  INotesStore,
  Result,
} from "../shared/types";
import { err, extractLinkTarget, ok } from "../shared/utils";

const CR_TYPE_SET: ReadonlySet<string> = new Set(CR_TYPES);
const SUB_SECTION_HEADINGS: ReadonlySet<string> = new Set([
  "子领域",
  "下属领域",
  "子议题",
  "下属议题",
  "子理论",
  "下属理论",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function canonicalPairId(nodeIdA: string, nodeIdB: string): { id: string; nodeIdA: string; nodeIdB: string } {
  const [first, second] = nodeIdA <= nodeIdB ? [nodeIdA, nodeIdB] : [nodeIdB, nodeIdA];
  return { id: `${first}--${second}`, nodeIdA: first, nodeIdB: second };
}

/**
 * 沿 frontmatter parents 逐级向上收集全部祖先节点 CRUID（纯内存读取，带环保护）。
 */
export function createAncestorLookup(
  app: App,
  notes: Pick<INotesStore, "getFileByCruid" | "getCruidByPath">,
): (nodeId: string) => ReadonlySet<string> {
  return (nodeId: string): ReadonlySet<string> => {
    const ancestors = new Set<string>();
    const stack = [nodeId];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const file = notes.getFileByCruid(current);
      if (!file) continue;
      const parents: unknown = app.metadataCache?.getFileCache?.(file)?.frontmatter?.parents;
      if (!parents) continue;
      const list = Array.isArray(parents) ? parents : [parents];
      for (const rawParent of list) {
        if (typeof rawParent !== "string" || !rawParent.trim()) continue;
        const target = extractLinkTarget(rawParent);
        if (!target) continue;
        const parentFile = app.metadataCache?.getFirstLinkpathDest?.(target, file.path);
        const parentId = parentFile ? notes.getCruidByPath(parentFile.path) : undefined;
        if (!parentId || parentId === nodeId || ancestors.has(parentId)) continue;
        ancestors.add(parentId);
        stack.push(parentId);
      }
    }
    return ancestors;
  };
}

/**
 * 为查重过滤构造一次性的完整上下级快照（纯内存读取 metadataCache，零磁盘 I/O）：
 * 同时沿 frontmatter `parents` 与正文同类型结构子章节（`## 子领域`/`## 子议题`/`## 子理论` 等）建立父子边，
 * 既保持 frontmatter `parents` 轻量，又避免已明确互为上下级的概念被误报为重复笔记。
 */
export function createDuplicateHierarchySnapshot(
  app: App,
  notes: Pick<INotesStore, "getFileByCruid" | "getCruidByPath" | "listKnowledgeFiles">,
): () => (nodeId: string) => ReadonlySet<string> {
  return () => {
    const directParents = new Map<string, Set<string>>();
    const addEdge = (childId: string, parentId: string): void => {
      if (!childId || !parentId || childId === parentId) return;
      let set = directParents.get(childId);
      if (!set) {
        set = new Set();
        directParents.set(childId, set);
      }
      set.add(parentId);
    };

    for (const { cruid, file } of notes.listKnowledgeFiles()) {
      const cache = app.metadataCache?.getFileCache?.(file);
      if (!cache) continue;

      // 1) frontmatter parents：parentId -> cruid
      const parents: unknown = cache.frontmatter?.parents;
      if (parents) {
        const list = Array.isArray(parents) ? parents : [parents];
        for (const rawParent of list) {
          if (typeof rawParent !== "string" || !rawParent.trim()) continue;
          const target = extractLinkTarget(rawParent);
          if (!target) continue;
          const parentFile = app.metadataCache?.getFirstLinkpathDest?.(target, file.path);
          const parentId = parentFile ? notes.getCruidByPath(parentFile.path) : undefined;
          if (parentId) addEdge(cruid, parentId);
        }
      }

      // 2) 正文结构子章节（子领域/子议题/子理论）：cruid -> targetId
      const headings = cache.headings;
      const links = cache.links;
      if (!headings?.length || !links?.length) continue;

      const sortedHeadings = [...headings].sort((a, b) => a.position.start.line - b.position.start.line);
      const ranges: Array<{ start: number; end: number }> = [];
      for (let i = 0; i < sortedHeadings.length; i++) {
        const h = sortedHeadings[i];
        if (h.level !== 2 || !SUB_SECTION_HEADINGS.has(h.heading.trim())) continue;
        let end = Number.POSITIVE_INFINITY;
        for (let j = i + 1; j < sortedHeadings.length; j++) {
          if (sortedHeadings[j].level <= 2) {
            end = sortedHeadings[j].position.start.line;
            break;
          }
        }
        ranges.push({ start: h.position.start.line, end });
      }
      if (ranges.length === 0) continue;

      for (const link of links) {
        const line = link.position?.start?.line;
        if (typeof line !== "number") continue;
        if (!ranges.some((r) => line > r.start && line < r.end)) continue;
        const targetFile = app.metadataCache?.getFirstLinkpathDest?.(link.link, file.path);
        const targetId = targetFile ? notes.getCruidByPath(targetFile.path) : undefined;
        if (targetId) addEdge(targetId, cruid);
      }
    }

    const cacheByNode = new Map<string, ReadonlySet<string>>();
    return (nodeId: string): ReadonlySet<string> => {
      const cached = cacheByNode.get(nodeId);
      if (cached) return cached;
      const ancestors = new Set<string>();
      const stack = [nodeId];
      while (stack.length > 0) {
        const current = stack.pop()!;
        const parents = directParents.get(current);
        if (!parents) continue;
        for (const parentId of parents) {
          if (parentId === nodeId || ancestors.has(parentId)) continue;
          ancestors.add(parentId);
          stack.push(parentId);
        }
      }
      cacheByNode.set(nodeId, ancestors);
      return ancestors;
    };
  };
}

/** 只保留最具体的上级：某个上级若是另一上级的祖先，或与前面的上级是同一篇笔记，则去掉。 */
export function dropAncestorParents(
  app: App,
  notes: Pick<INotesStore, "getFileByCruid" | "getCruidByPath">,
  parents: readonly string[],
  sourcePath: string,
): string[] {
  const ancestorsOf = createAncestorLookup(app, notes);
  const ids = parents.map((parent) => {
    const file = app.metadataCache?.getFirstLinkpathDest?.(extractLinkTarget(parent), sourcePath);
    return file ? notes.getCruidByPath(file.path) : undefined;
  });
  return parents.filter((_, index) => {
    const id = ids[index];
    if (!id) return true;
    if (ids.indexOf(id) < index) return false;
    // 两个上级互为祖先说明层级成环，此时都保留，留给用户处理。
    return !ids.some((other) => other && other !== id && ancestorsOf(other).has(id) && !ancestorsOf(id).has(other));
  });
}

function parseDuplicatePair(value: unknown): DuplicatePair | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.nodeIdA !== "string" || !value.nodeIdA) return null;
  if (typeof value.nodeIdB !== "string" || !value.nodeIdB) return null;
  if (typeof value.type !== "string" || !CR_TYPE_SET.has(value.type)) return null;
  if (typeof value.similarity !== "number" || !Number.isFinite(value.similarity)) return null;
  if (value.similarity < 0 || value.similarity > 1 + 1e-10) return null;
  if (value.status !== "pending" && value.status !== "dismissed") return null;

  return {
    id: value.id,
    nodeIdA: value.nodeIdA,
    nodeIdB: value.nodeIdB,
    type: value.type as CRType,
    similarity: Math.min(1, value.similarity),
    status: value.status,
  };
}

function parseStore(raw: unknown): DuplicatePairsStore | null {
  if (!isRecord(raw) || raw.version !== "1.0.0" || !Array.isArray(raw.pairs)) return null;
  const pairs: DuplicatePair[] = [];
  const seen = new Set<string>();
  for (const item of raw.pairs) {
    const pair = parseDuplicatePair(item);
    if (!pair || seen.has(pair.id)) return null;
    seen.add(pair.id);
    pairs.push(pair);
  }
  return { version: "1.0.0", pairs };
}

async function atomicWriteJson(filePath: string, data: DuplicatePairsStore): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface DuplicateStoreOptions {
  getThreshold?: () => number;
  getAncestorIds?: (nodeId: string) => ReadonlySet<string>;
  createHierarchySnapshot?: () => (nodeId: string) => ReadonlySet<string>;
  logger?: ILogger;
}

export class DuplicateStore implements IDuplicateStore {
  private readonly storePath: string;
  private readonly getThreshold: () => number;
  private readonly getAncestorIds: (nodeId: string) => ReadonlySet<string>;
  private readonly createHierarchySnapshot?: () => (nodeId: string) => ReadonlySet<string>;
  private readonly logger?: ILogger;
  private readonly listeners = new Set<() => void>();

  private store: DuplicatePairsStore = { version: "1.0.0", pairs: [] };
  private mutationQueue: Promise<void> = Promise.resolve();
  private lastVisibleKey = "";

  constructor(pluginDir: string, options: DuplicateStoreOptions = {}) {
    this.storePath = path.join(pluginDir, "data", "duplicate-pairs.json");
    this.getThreshold = options.getThreshold ?? (() => 0.72);
    this.getAncestorIds = options.getAncestorIds ?? (() => new Set());
    this.createHierarchySnapshot = options.createHierarchySnapshot;
    this.logger = options.logger;
  }

  async load(): Promise<Result<void>> {
    return this.enqueue(async () => {
      let raw: string;
      try {
        raw = await fs.readFile(this.storePath, "utf8");
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === "ENOENT") {
          this.store = { version: "1.0.0", pairs: [] };
          this.lastVisibleKey = "";
          return ok(undefined);
        }
        return err("E303_STORAGE_ERROR", "读取 duplicate-pairs.json 失败", error);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error) {
        return err("E303_STORAGE_ERROR", "duplicate-pairs.json 不是有效 JSON", error);
      }

      const store = parseStore(parsed);
      if (!store) {
        return err("E303_STORAGE_ERROR", "duplicate-pairs.json 格式无效");
      }

      this.store = store;
      this.lastVisibleKey = this.visibleKey(this.getPendingPairs());
      return ok(undefined);
    });
  }

  getPendingPairs(): DuplicatePair[] {
    const threshold = this.getThreshold();
    let ancestorsOf: (nodeId: string) => ReadonlySet<string>;
    if (this.createHierarchySnapshot) {
      ancestorsOf = this.createHierarchySnapshot();
    } else {
      const ancestorCache = new Map<string, ReadonlySet<string>>();
      ancestorsOf = (nodeId: string): ReadonlySet<string> => {
        let set = ancestorCache.get(nodeId);
        if (!set) {
          set = this.getAncestorIds(nodeId);
          ancestorCache.set(nodeId, set);
        }
        return set;
      };
    }

    return this.store.pairs
      .filter((pair) => pair.status === "pending" && pair.similarity >= threshold)
      .filter((pair) => !ancestorsOf(pair.nodeIdA).has(pair.nodeIdB) && !ancestorsOf(pair.nodeIdB).has(pair.nodeIdA))
      .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id))
      .map((pair) => ({ ...pair }));
  }

  getPair(pairId: string): DuplicatePair | undefined {
    const pair = this.store.pairs.find((item) => item.id === pairId);
    return pair ? { ...pair } : undefined;
  }

  async refreshForNode(
    uid: string,
    type: CRType,
    matches: Array<{ uid: string; similarity: number }>,
  ): Promise<Result<void>> {
    return this.enqueue(async () => {
      const previous = this.store.pairs;
      const dismissedIds = new Set(
        previous
          .filter((pair) => (pair.nodeIdA === uid || pair.nodeIdB === uid) && pair.status === "dismissed")
          .map((pair) => pair.id),
      );

      const deduped = new Map<string, DuplicatePair>();
      for (const match of matches) {
        if (!match.uid || match.uid === uid) continue;
        if (!Number.isFinite(match.similarity)) continue;
        const clamped = Math.max(0, Math.min(1, match.similarity));
        const { id, nodeIdA, nodeIdB } = canonicalPairId(uid, match.uid);
        const existing = deduped.get(id);
        if (existing && existing.similarity >= clamped) continue;
        deduped.set(id, {
          id,
          nodeIdA,
          nodeIdB,
          type,
          similarity: clamped,
          status: dismissedIds.has(id) ? "dismissed" : "pending",
        });
      }

      const nextPairs = [
        ...previous.filter((pair) => pair.nodeIdA !== uid && pair.nodeIdB !== uid),
        ...deduped.values(),
      ];
      return this.commitPairs(nextPairs);
    });
  }

  /** 用本地全量向量比对结果替换 pending 相似对，同时永久保留所有既有 dismissed 记录。 */
  async replaceAllPairs(
    matches: Array<{ nodeIdA: string; nodeIdB: string; type: CRType; similarity: number }>,
  ): Promise<Result<void>> {
    return this.enqueue(async () => {
      const dismissedById = new Map<string, DuplicatePair>();
      for (const pair of this.store.pairs) {
        if (pair.status === "dismissed") dismissedById.set(pair.id, pair);
      }

      const deduped = new Map<string, DuplicatePair>();
      for (const match of matches) {
        if (!match.nodeIdA || !match.nodeIdB || match.nodeIdA === match.nodeIdB) continue;
        if (!Number.isFinite(match.similarity)) continue;
        const clamped = Math.max(0, Math.min(1, match.similarity));
        const { id, nodeIdA, nodeIdB } = canonicalPairId(match.nodeIdA, match.nodeIdB);
        const dismissed = dismissedById.get(id);
        if (dismissed) {
          // 保留用户已忽略状态，并同步最新相似度。
          dismissedById.set(id, { ...dismissed, similarity: clamped });
          continue;
        }
        const existing = deduped.get(id);
        if (existing && existing.similarity >= clamped) continue;
        deduped.set(id, {
          id,
          nodeIdA,
          nodeIdB,
          type: match.type,
          similarity: clamped,
          status: "pending",
        });
      }

      const nextPairs = [
        ...Array.from(deduped.values()).sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id)),
        ...dismissedById.values(),
      ];
      return this.commitPairs(nextPairs);
    });
  }

  async dismissPair(pairId: string): Promise<Result<void>> {
    return this.enqueue(async () => {
      const idx = this.store.pairs.findIndex((pair) => pair.id === pairId);
      if (idx < 0) return err("E311_NOT_FOUND", `未找到重复对: ${pairId}`);
      if (this.store.pairs[idx].status === "dismissed") return ok(undefined);

      const nextPairs = this.store.pairs.map((pair, i) => (i === idx ? { ...pair, status: "dismissed" as const } : pair));
      return this.commitPairs(nextPairs);
    });
  }

  async dismissPairs(pairIds: readonly string[]): Promise<Result<number>> {
    return this.enqueue(async () => {
      const targetSet = new Set(pairIds);
      if (targetSet.size === 0) return ok(0);
      let count = 0;
      const nextPairs = this.store.pairs.map((pair) => {
        if (targetSet.has(pair.id) && pair.status !== "dismissed") {
          count += 1;
          return { ...pair, status: "dismissed" as const };
        }
        return pair;
      });
      if (count === 0) return ok(0);
      const saved = await this.commitPairs(nextPairs);
      return saved.ok ? ok(count) : saved;
    });
  }

  async removePairsByNodeId(nodeId: string): Promise<Result<number>> {
    return this.enqueue(async () => {
      const nextPairs = this.store.pairs.filter((pair) => pair.nodeIdA !== nodeId && pair.nodeIdB !== nodeId);
      const removed = this.store.pairs.length - nextPairs.length;
      if (removed === 0) return ok(0);
      const saved = await this.commitPairs(nextPairs);
      return saved.ok ? ok(removed) : saved;
    });
  }

  /** 元数据缓存变化后调用；仅当可见候选列表变化时通知订阅者。 */
  refreshHierarchy(): void {
    const key = this.visibleKey(this.getPendingPairs());
    if (key === this.lastVisibleKey) return;
    this.lastVisibleKey = key;
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async commitPairs(nextPairs: DuplicatePair[]): Promise<Result<void>> {
    const nextStore: DuplicatePairsStore = { version: "1.0.0", pairs: nextPairs };
    try {
      await atomicWriteJson(this.storePath, nextStore);
    } catch (error) {
      this.logger?.error("DuplicateStore", "保存 duplicate-pairs.json 失败", error);
      return err("E303_STORAGE_ERROR", "保存重复对失败", error);
    }
    this.store = nextStore;
    this.lastVisibleKey = this.visibleKey(this.getPendingPairs());
    this.notify();
    return ok(undefined);
  }

  private visibleKey(pairs: DuplicatePair[]): string {
    return pairs.map((pair) => pair.id).join("\n");
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.logger?.error("DuplicateStore", "重复对监听器执行失败", error);
      }
    }
  }

  private enqueue<T>(operation: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
