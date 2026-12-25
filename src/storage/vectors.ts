/**
 * 二进制向量存储（Float32Array 紧凑存储 + v1 JSON 索引自动无损迁移）
 * - 磁盘布局：<pluginDir>/data/vectors.bin（L2 归一化 Float32Array）+ vectors-meta.json（2.0.0）
 * - 首次 load() 若未发现二进制索引，自动读取 legacy data/vectors/index.json 与 <type>/<uid>.json 迁移，
 *   保留原 v1 文件不删，确保零数据丢失。
 * - 闲置 5 分钟后自动释放内存 Float32Array 缓冲，保持低内存占用。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CR_TYPES } from "../shared/types";
import type {
  CRType,
  ILogger,
  IVectorStore,
  Result,
  VectorEntry,
  VectorMetaEntry,
  VectorStoreMeta,
} from "../shared/types";
import { err, ok } from "../shared/utils";

const CACHE_IDLE_MS = 5 * 60 * 1000;
const CR_TYPE_SET: ReadonlySet<string> = new Set(CR_TYPES);

interface LegacyVectorMeta {
  version: "1.0.0";
  embeddingProfile: string;
  embeddingModel: string;
  dimensions: number;
  concepts: Record<string, { type: CRType; sourceHash?: string }>;
}

interface LegacyConceptVector {
  id: string;
  type: CRType;
  embedding: number[];
  metadata?: {
    createdAt?: number;
    updatedAt?: number;
    embeddingModel?: string;
    dimensions?: number;
    sourceHash?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeSegment(value: string): boolean {
  return value.length > 0 && !value.includes("/") && !value.includes("\\") && !value.includes("\0") && value !== "." && value !== "..";
}

function normalizeToFloat32(input: number[] | Float32Array): Result<Float32Array> {
  if (input.length === 0) {
    return err("E101_INVALID_INPUT", "向量不能为空");
  }
  let sumSq = 0;
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    if (!Number.isFinite(v)) {
      return err("E101_INVALID_INPUT", "向量包含非有限数值");
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) {
    return err("E101_INVALID_INPUT", "向量不能为全零");
  }
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = input[i] / norm;
  }
  return ok(out);
}

function dotProductFloat32(a: Float32Array, b: Float32Array, bOffset: number): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[bOffset + i];
  }
  return Math.max(-1, Math.min(1, sum));
}

async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

export interface VectorStoreOptions {
  profile?: string;
  model?: string;
  dimensions?: number;
  idleReleaseMs?: number;
  logger?: ILogger;
}

export class VectorStore implements IVectorStore {
  private readonly dataDir: string;
  private readonly binPath: string;
  private readonly metaPath: string;
  private readonly legacyDir: string;
  private readonly legacyIndexPath: string;
  private readonly idleReleaseMs: number;
  private readonly logger?: ILogger;

  private profile: string;
  private model: string;
  private configuredDimensions?: number;
  private meta: VectorStoreMeta | null = null;
  private buffer: Float32Array | null = null;
  private indexByUid = new Map<string, number>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(pluginDir: string, options: VectorStoreOptions = {}) {
    this.dataDir = path.join(pluginDir, "data");
    this.binPath = path.join(this.dataDir, "vectors.bin");
    this.metaPath = path.join(this.dataDir, "vectors-meta.json");
    this.legacyDir = path.join(this.dataDir, "vectors");
    this.legacyIndexPath = path.join(this.legacyDir, "index.json");
    this.profile = options.profile?.trim() ?? "";
    this.model = options.model?.trim() ?? "";
    this.configuredDimensions = Number.isInteger(options.dimensions) && (options.dimensions ?? 0) > 0
      ? options.dimensions
      : undefined;
    this.idleReleaseMs = options.idleReleaseMs ?? CACHE_IDLE_MS;
    this.logger = options.logger;
  }

  getMeta(): VectorStoreMeta | null {
    if (!this.meta) return null;
    return {
      ...this.meta,
      entries: this.meta.entries.map((entry) => ({ ...entry })),
    };
  }

  getEntryCount(): number {
    return this.meta?.entries.length ?? 0;
  }

  getSourceHash(uid: string): string | undefined {
    const idx = this.indexByUid.get(uid);
    if (idx === undefined || !this.meta) return undefined;
    return this.meta.entries[idx]?.sourceHash;
  }

  isBufferLoaded(): boolean {
    return this.buffer !== null;
  }

  async load(): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    return this.enqueue(() => this.loadInternal());
  }

  async upsert(entry: VectorEntry): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    const uid = entry.uid.trim();
    if (!uid) return err("E101_INVALID_INPUT", "向量 UID 不能为空");
    const normalized = normalizeToFloat32(entry.embedding);
    if (!normalized.ok) return normalized;

    return this.enqueue(async () => {
      const ready = await this.ensureLoadedWithBuffer();
      if (!ready.ok) return ready;
      const meta = this.meta!;

      if (meta.dimensions === 0) {
        meta.dimensions = normalized.value.length;
      } else if (meta.dimensions !== normalized.value.length) {
        return err("E101_INVALID_INPUT", `向量维度不匹配: 期望 ${meta.dimensions}，实际 ${normalized.value.length}`);
      }

      const dim = meta.dimensions;
      const now = Date.now();
      const existingIdx = this.indexByUid.get(uid);
      let nextBuffer = this.buffer ?? new Float32Array(0);

      if (existingIdx !== undefined) {
        const current = meta.entries[existingIdx];
        meta.entries[existingIdx] = {
          uid,
          type: entry.type,
          ...(entry.sourceHash !== undefined ? { sourceHash: entry.sourceHash } : {}),
          createdAt: current.createdAt,
          updatedAt: now,
        };
        nextBuffer.set(normalized.value, existingIdx * dim);
      } else {
        const grown = new Float32Array((meta.entries.length + 1) * dim);
        grown.set(nextBuffer, 0);
        grown.set(normalized.value, meta.entries.length * dim);
        nextBuffer = grown;
        this.indexByUid.set(uid, meta.entries.length);
        meta.entries.push({
          uid,
          type: entry.type,
          ...(entry.sourceHash !== undefined ? { sourceHash: entry.sourceHash } : {}),
          createdAt: now,
          updatedAt: now,
        });
      }

      this.buffer = nextBuffer;
      const saved = await this.persist();
      if (saved.ok) this.scheduleIdleRelease();
      return saved;
    });
  }

  async delete(uid: string): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    return this.enqueue(async () => {
      const ready = await this.ensureLoadedWithBuffer();
      if (!ready.ok) return ready;
      const meta = this.meta!;
      const idx = this.indexByUid.get(uid);
      if (idx === undefined) return ok(undefined);

      const dim = meta.dimensions;
      const lastIdx = meta.entries.length - 1;
      const oldBuffer = this.buffer ?? new Float32Array(0);
      const nextBuffer = new Float32Array(lastIdx * dim);

      // 将末尾元素交换填补空位，避免整体搬移整个数组。
      if (lastIdx > 0) {
        nextBuffer.set(oldBuffer.subarray(0, lastIdx * dim), 0);
      }
      if (idx !== lastIdx) {
        nextBuffer.set(oldBuffer.subarray(lastIdx * dim, (lastIdx + 1) * dim), idx * dim);
        const moved = meta.entries[lastIdx];
        meta.entries[idx] = moved;
        this.indexByUid.set(moved.uid, idx);
      }

      meta.entries.pop();
      this.indexByUid.delete(uid);
      this.buffer = nextBuffer;

      const saved = await this.persist();
      if (saved.ok) this.scheduleIdleRelease();
      return saved;
    });
  }

  async search(
    type: CRType,
    embedding: number[] | Float32Array,
    threshold: number,
    excludeUid?: string,
  ): Promise<Result<Array<{ uid: string; similarity: number }>>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    const query = normalizeToFloat32(embedding);
    if (!query.ok) return query;

    return this.enqueue(async () => {
      const ready = await this.ensureLoadedWithBuffer();
      if (!ready.ok) return ready;
      const meta = this.meta!;
      const buffer = this.buffer!;
      const dim = meta.dimensions;

      if (meta.entries.length === 0 || dim === 0) {
        this.scheduleIdleRelease();
        return ok([]);
      }
      if (query.value.length !== dim) {
        return err("E101_INVALID_INPUT", `查询向量维度不匹配: 期望 ${dim}，实际 ${query.value.length}`);
      }

      const matches: Array<{ uid: string; similarity: number }> = [];
      for (let i = 0; i < meta.entries.length; i++) {
        const entry = meta.entries[i];
        if (entry.type !== type || entry.uid === excludeUid) continue;
        const similarity = dotProductFloat32(query.value, buffer, i * dim);
        if (similarity >= threshold) {
          matches.push({ uid: entry.uid, similarity });
        }
      }
      matches.sort((a, b) => b.similarity - a.similarity);
      this.scheduleIdleRelease();
      return ok(matches);
    });
  }

  /** 基于本地已存向量计算全部同类型且达到阈值的相似对（零模型调用）。 */
  async findAllPairs(
    threshold: number,
  ): Promise<Result<Array<{ nodeIdA: string; nodeIdB: string; type: CRType; similarity: number }>>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    return this.enqueue(async () => {
      const ready = await this.ensureLoadedWithBuffer();
      if (!ready.ok) return ready;
      const meta = this.meta!;
      const buffer = this.buffer!;
      const dim = meta.dimensions;
      if (meta.entries.length < 2 || dim === 0) {
        this.scheduleIdleRelease();
        return ok([]);
      }

      const byType = new Map<CRType, number[]>();
      for (let i = 0; i < meta.entries.length; i++) {
        const type = meta.entries[i].type;
        let list = byType.get(type);
        if (!list) {
          list = [];
          byType.set(type, list);
        }
        list.push(i);
      }

      const pairs: Array<{ nodeIdA: string; nodeIdB: string; type: CRType; similarity: number }> = [];
      for (const [type, indices] of byType) {
        for (let a = 0; a < indices.length; a++) {
          const idxA = indices[a];
          const vecA = buffer.subarray(idxA * dim, (idxA + 1) * dim);
          const uidA = meta.entries[idxA].uid;
          for (let b = a + 1; b < indices.length; b++) {
            const idxB = indices[b];
            const similarity = dotProductFloat32(vecA, buffer, idxB * dim);
            if (similarity >= threshold) {
              pairs.push({ nodeIdA: uidA, nodeIdB: meta.entries[idxB].uid, type, similarity });
            }
          }
        }
      }

      pairs.sort((a, b) => b.similarity - a.similarity);
      this.scheduleIdleRelease();
      return ok(pairs);
    });
  }

  async reconfigure(profile: string, model: string, dimensions?: number): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    const nextProfile = profile.trim();
    const nextModel = model.trim();
    const nextDim = Number.isInteger(dimensions) && (dimensions ?? 0) > 0 ? dimensions : undefined;

    return this.enqueue(async () => {
      if (!this.meta) {
        const loaded = await this.loadInternal();
        if (!loaded.ok) return loaded;
      }
      const meta = this.meta!;
      const profileSame = meta.embeddingProfile === nextProfile;
      const modelSame = meta.embeddingModel === nextModel;
      const dimSame = nextDim === undefined || meta.dimensions === 0 || meta.dimensions === nextDim;

      this.profile = nextProfile;
      this.model = nextModel;
      this.configuredDimensions = nextDim;

      if (profileSame && modelSame && dimSame) {
        return ok(undefined);
      }
      return this.resetInternal(nextProfile, nextModel, nextDim ?? 0);
    });
  }

  async reset(): Promise<Result<void>> {
    if (this.disposed) return err("E310_INVALID_STATE", "向量存储已释放");
    return this.enqueue(() => this.resetInternal(this.profile, this.model, this.configuredDimensions ?? 0));
  }

  async listLegacyVectorFiles(): Promise<string[]> {
    return listFilesRecursive(this.legacyDir);
  }

  async cleanupLegacyVectorFiles(): Promise<Result<number>> {
    try {
      const files = await listFilesRecursive(this.legacyDir);
      if (files.length === 0) return ok(0);
      await fs.rm(this.legacyDir, { recursive: true, force: true });
      this.logger?.info("VectorStore", "已清理旧版向量 JSON 文件", { removedCount: files.length });
      return ok(files.length);
    } catch (error) {
      return err("E303_STORAGE_ERROR", "清理旧版向量文件失败", error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.buffer = null;
  }

  private async loadInternal(): Promise<Result<void>> {
    const hasMeta = await exists(this.metaPath);
    const hasBin = await exists(this.binPath);

    if (hasMeta && hasBin) {
      return this.loadBinaryStore();
    }

    if (await exists(this.legacyIndexPath)) {
      const migrated = await this.migrateFromLegacy();
      if (migrated.ok) return ok(undefined);
      this.logger?.warn("VectorStore", "旧版向量索引迁移失败，初始化空索引", {
        code: migrated.error.code,
        message: migrated.error.message,
      });
    }

    return this.resetInternal(this.profile, this.model, this.configuredDimensions ?? 0);
  }

  private async loadBinaryStore(): Promise<Result<void>> {
    let rawMeta: unknown;
    try {
      rawMeta = JSON.parse(await fs.readFile(this.metaPath, "utf8")) as unknown;
    } catch (error) {
      return err("E303_STORAGE_ERROR", "读取 vectors-meta.json 失败", error);
    }

    const parsed = this.parseMeta(rawMeta);
    if (!parsed) {
      return err("E303_STORAGE_ERROR", "vectors-meta.json 格式无效");
    }

    let rawBin: Buffer;
    try {
      rawBin = await fs.readFile(this.binPath);
    } catch (error) {
      return err("E303_STORAGE_ERROR", "读取 vectors.bin 失败", error);
    }

    const expectedBytes = parsed.entries.length * parsed.dimensions * Float32Array.BYTES_PER_ELEMENT;
    if (rawBin.byteLength !== expectedBytes) {
      return err("E303_STORAGE_ERROR", `vectors.bin 字节长度不匹配: 期望 ${expectedBytes}，实际 ${rawBin.byteLength}`);
    }

    // 复制到独立 ArrayBuffer，避免 Node Buffer 池未 4 字节对齐导致 Float32Array 报错。
    const aligned = new ArrayBuffer(rawBin.byteLength);
    new Uint8Array(aligned).set(rawBin);
    this.meta = parsed;
    this.buffer = new Float32Array(aligned);
    this.rebuildUidMap();
    this.profile = this.profile || parsed.embeddingProfile;
    this.model = this.model || parsed.embeddingModel;
    this.scheduleIdleRelease();
    return ok(undefined);
  }

  private async migrateFromLegacy(): Promise<Result<void>> {
    let rawLegacy: unknown;
    try {
      rawLegacy = JSON.parse(await fs.readFile(this.legacyIndexPath, "utf8")) as unknown;
    } catch (error) {
      return err("E303_STORAGE_ERROR", "读取旧版 vectors/index.json 失败", error);
    }

    const legacy = this.parseLegacyMeta(rawLegacy);
    if (!legacy) {
      return err("E303_STORAGE_ERROR", "旧版 vectors/index.json 格式无效");
    }

    const entries: VectorMetaEntry[] = [];
    const vectors: Float32Array[] = [];
    let dimensions = legacy.dimensions > 0 ? legacy.dimensions : 0;
    const now = Date.now();

    for (const [uid, concept] of Object.entries(legacy.concepts)) {
      if (!isSafeSegment(uid)) {
        this.logger?.warn("VectorStore", "跳过不安全的旧版向量 UID", { uid });
        continue;
      }
      const filePath = path.join(this.legacyDir, concept.type, `${uid}.json`);
      let legacyVector: LegacyConceptVector | null = null;
      try {
        const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
        if (isRecord(parsed) && Array.isArray(parsed.embedding)) {
          legacyVector = parsed as unknown as LegacyConceptVector;
        }
      } catch {
        this.logger?.warn("VectorStore", "跳过无法读取的旧版向量文件", { uid, type: concept.type });
        continue;
      }
      if (!legacyVector) continue;

      const normalized = normalizeToFloat32(legacyVector.embedding);
      if (!normalized.ok) {
        this.logger?.warn("VectorStore", "跳过无效的旧版向量数值", { uid, type: concept.type });
        continue;
      }
      if (dimensions === 0) {
        dimensions = normalized.value.length;
      } else if (normalized.value.length !== dimensions) {
        this.logger?.warn("VectorStore", "跳过维度不匹配的旧版向量", { uid, expected: dimensions, actual: normalized.value.length });
        continue;
      }

      const sourceHash = concept.sourceHash ?? legacyVector.metadata?.sourceHash;
      entries.push({
        uid,
        type: concept.type,
        ...(sourceHash !== undefined ? { sourceHash } : {}),
        createdAt: typeof legacyVector.metadata?.createdAt === "number" ? legacyVector.metadata.createdAt : now,
        updatedAt: typeof legacyVector.metadata?.updatedAt === "number" ? legacyVector.metadata.updatedAt : now,
      });
      vectors.push(normalized.value);
    }

    const packed = new Float32Array(vectors.length * dimensions);
    for (let i = 0; i < vectors.length; i++) {
      packed.set(vectors[i], i * dimensions);
    }

    this.meta = {
      version: "2.0.0",
      embeddingProfile: legacy.embeddingProfile,
      embeddingModel: legacy.embeddingModel,
      dimensions,
      entries,
    };
    this.buffer = packed;
    this.rebuildUidMap();
    this.profile = legacy.embeddingProfile;
    this.model = legacy.embeddingModel;
    this.configuredDimensions = dimensions > 0 ? dimensions : this.configuredDimensions;

    const saved = await this.persist();
    if (!saved.ok) return saved;
    this.scheduleIdleRelease();
    this.logger?.info("VectorStore", "已自动迁移旧版 JSON 向量至二进制存储", {
      migratedCount: entries.length,
      dimensions,
      model: legacy.embeddingModel,
    });
    return ok(undefined);
  }

  private async ensureLoadedWithBuffer(): Promise<Result<void>> {
    if (!this.meta) {
      const loaded = await this.loadInternal();
      if (!loaded.ok) return loaded;
    }
    if (this.buffer !== null) return ok(undefined);

    const meta = this.meta!;
    const expectedBytes = meta.entries.length * meta.dimensions * Float32Array.BYTES_PER_ELEMENT;
    if (expectedBytes === 0) {
      this.buffer = new Float32Array(0);
      return ok(undefined);
    }
    try {
      const rawBin = await fs.readFile(this.binPath);
      if (rawBin.byteLength !== expectedBytes) {
        return err("E303_STORAGE_ERROR", `vectors.bin 字节长度不匹配: 期望 ${expectedBytes}，实际 ${rawBin.byteLength}`);
      }
      const aligned = new ArrayBuffer(rawBin.byteLength);
      new Uint8Array(aligned).set(rawBin);
      this.buffer = new Float32Array(aligned);
      return ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", "重新加载 vectors.bin 失败", error);
    }
  }

  private async resetInternal(profile: string, model: string, dimensions: number): Promise<Result<void>> {
    this.meta = {
      version: "2.0.0",
      embeddingProfile: profile,
      embeddingModel: model,
      dimensions,
      entries: [],
    };
    this.buffer = new Float32Array(0);
    this.indexByUid.clear();
    const saved = await this.persist();
    if (saved.ok) this.scheduleIdleRelease();
    return saved;
  }

  private async persist(): Promise<Result<void>> {
    if (!this.meta || !this.buffer) {
      return err("E310_INVALID_STATE", "向量存储尚未初始化");
    }
    try {
      const bytes = new Uint8Array(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
      // 先写二进制载荷再写元数据，避免元数据指向尚未落盘的向量偏移。
      await atomicWriteFile(this.binPath, bytes);
      await atomicWriteFile(this.metaPath, JSON.stringify(this.meta, null, 2));
      return ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", "写入二进制向量存储失败", error);
    }
  }

  private parseMeta(raw: unknown): VectorStoreMeta | null {
    if (!isRecord(raw) || raw.version !== "2.0.0") return null;
    if (typeof raw.embeddingProfile !== "string" || typeof raw.embeddingModel !== "string") return null;
    if (!Number.isSafeInteger(raw.dimensions) || (raw.dimensions as number) < 0) return null;
    if (!Array.isArray(raw.entries)) return null;

    const entries: VectorMetaEntry[] = [];
    const seen = new Set<string>();
    for (const item of raw.entries) {
      if (!isRecord(item)) return null;
      if (typeof item.uid !== "string" || !item.uid || seen.has(item.uid)) return null;
      if (typeof item.type !== "string" || !CR_TYPE_SET.has(item.type)) return null;
      if (typeof item.createdAt !== "number" || typeof item.updatedAt !== "number") return null;
      seen.add(item.uid);
      entries.push({
        uid: item.uid,
        type: item.type as CRType,
        ...(typeof item.sourceHash === "string" ? { sourceHash: item.sourceHash } : {}),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }

    return {
      version: "2.0.0",
      embeddingProfile: raw.embeddingProfile,
      embeddingModel: raw.embeddingModel,
      dimensions: raw.dimensions as number,
      entries,
    };
  }

  private parseLegacyMeta(raw: unknown): LegacyVectorMeta | null {
    if (!isRecord(raw) || raw.version !== "1.0.0") return null;
    if (typeof raw.embeddingProfile !== "string" || typeof raw.embeddingModel !== "string") return null;
    if (!Number.isSafeInteger(raw.dimensions) || (raw.dimensions as number) < 0) return null;
    if (!isRecord(raw.concepts)) return null;

    const concepts: LegacyVectorMeta["concepts"] = {};
    for (const [uid, meta] of Object.entries(raw.concepts)) {
      if (!isRecord(meta) || typeof meta.type !== "string" || !CR_TYPE_SET.has(meta.type)) continue;
      concepts[uid] = {
        type: meta.type as CRType,
        ...(typeof meta.sourceHash === "string" ? { sourceHash: meta.sourceHash } : {}),
      };
    }

    return {
      version: "1.0.0",
      embeddingProfile: raw.embeddingProfile,
      embeddingModel: raw.embeddingModel,
      dimensions: raw.dimensions as number,
      concepts,
    };
  }

  private rebuildUidMap(): void {
    this.indexByUid.clear();
    if (!this.meta) return;
    for (let i = 0; i < this.meta.entries.length; i++) {
      this.indexByUid.set(this.meta.entries[i].uid, i);
    }
  }

  private scheduleIdleRelease(): void {
    this.clearIdleTimer();
    if (this.idleReleaseMs <= 0 || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.buffer = null;
    }, this.idleReleaseMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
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
