/**
 * Obsidian 原生笔记存储与 CRUID 索引
 * - 统一使用 Obsidian 原生 parseYaml / stringifyYaml / metadataCache / fileManager / vault API。
 * - 创建种子笔记拒绝覆盖已有文件；replaceIfUnchanged 在 vault.process 原子回调内执行 CAS。
 * - writeVerifiedReport 在单次原子写回内替换/追加核查标记块并设为 evergreen，保留标记块外内容与无关属性。
 */

import { TFile, normalizePath, parseYaml, stringifyYaml } from "obsidian";
import type { App, EventRef } from "obsidian";
import { CR_TYPES } from "../shared/types";
import type {
  CRFrontmatter,
  CRType,
  ConfirmedConcept,
  DirectoryScheme,
  ILogger,
  INotesStore,
  NoteState,
  Result,
} from "../shared/types";
import {
  VERIFY_END,
  VERIFY_START,
  err,
  formatCRTimestamp,
  formatConceptName,
  generateUuid,
  normalizeParents,
  ok,
  sanitizeFileName,
} from "../shared/utils";

const CR_TYPE_SET: ReadonlySet<string> = new Set(CR_TYPES);
const NOTE_STATE_SET: ReadonlySet<string> = new Set<NoteState>(["seed", "draft", "evergreen"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((item) => typeof item !== "string")) return null;
  return [...value];
}

function splitFrontmatter(raw: string): { yaml: string; body: string; eol: string } | null {
  const eol = raw.startsWith("---\r\n") ? "\r\n" : "\n";
  if (!raw.startsWith("---" + eol)) return null;

  // 只规范 YAML 的换行，写回属性时正文必须逐字保留。
  const lines = raw.split("\n");
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      endIndex = i;
      break;
    }
  }
  if (endIndex < 0) return null;

  const yaml = lines.slice(1, endIndex).join("\n").replace(/\r/g, "");
  const body = lines.slice(endIndex + 1).join("\n");
  return { yaml, body, eol };
}

function validateCRFrontmatter(value: unknown): CRFrontmatter | null {
  if (!isRecord(value)) return null;
  const cruid = typeof value.cruid === "string" && value.cruid.trim() ? value.cruid.trim() : null;
  const rawType = typeof value.type === "string" ? value.type.trim() : "";
  const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : null;
  const rawStatus = typeof value.status === "string" ? value.status.trim() : "";
  const created = typeof value.created === "string" && value.created.trim() ? value.created.trim() : null;
  const updated = typeof value.updated === "string" && value.updated.trim() ? value.updated.trim() : null;

  if (!cruid || !name || !created || !updated) return null;
  if (!CR_TYPE_SET.has(rawType) || !NOTE_STATE_SET.has(rawStatus)) return null;

  // Obsidian parseYaml 会将空的 YAML 列表键（如 `aliases:`）解析为 null，按空数组处理。
  const aliases = value.aliases === undefined || value.aliases === null ? [] : readStringArray(value.aliases);
  const tags = value.tags === undefined || value.tags === null ? [] : readStringArray(value.tags);
  const parents = value.parents === undefined || value.parents === null ? [] : readStringArray(value.parents);
  if (!aliases || !tags || !parents) return null;

  const sourceUids = value.sourceUids === undefined || value.sourceUids === null ? undefined : readStringArray(value.sourceUids);
  if (sourceUids === null) return null;

  return {
    cruid,
    type: rawType as CRType,
    name,
    status: rawStatus as NoteState,
    created,
    updated,
    aliases,
    tags,
    parents: normalizeParents(parents),
    ...(sourceUids ? { sourceUids } : {}),
  };
}

function formatFrontmatterHeader(data: Record<string, unknown>, eol: string): string {
  const yaml = stringifyYaml(data).replace(/\r?\n/g, eol).trimEnd();
  return `---${eol}${yaml}${eol}---${eol}`;
}

function isAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EEXIST" || /already exists/i.test(message);
}

/**
 * 基于 app.metadataCache 的轻量 CRUID 索引（单一真源）。
 */
export class CruidIndex {
  private readonly cruidToFile = new Map<string, TFile>();
  private readonly pathToCruid = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private eventRefs: Array<{ target: "metadata" | "vault"; ref: EventRef }> = [];
  private started = false;

  constructor(private readonly app: App) {}

  start(): void {
    if (this.started) return;
    this.started = true;

    const files = this.app.vault?.getMarkdownFiles?.() ?? [];
    for (const file of files) {
      this.upsertFromCache(file);
    }

    if (typeof this.app.metadataCache?.on === "function") {
      const ref = this.app.metadataCache.on("changed", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        if (this.upsertFromCache(file)) this.notify();
      });
      this.eventRefs.push({ target: "metadata", ref });
    }

    if (typeof this.app.vault?.on === "function") {
      const renameRef = this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        const known = this.pathToCruid.get(oldPath);
        if (known) {
          this.pathToCruid.delete(oldPath);
          if (file.extension === "md") {
            this.pathToCruid.set(file.path, known);
            this.cruidToFile.set(known, file);
          } else {
            this.cruidToFile.delete(known);
          }
          this.notify();
          return;
        }
        if (file.extension === "md" && this.upsertFromCache(file)) {
          this.notify();
        }
      });
      this.eventRefs.push({ target: "vault", ref: renameRef });

      const deleteRef = this.app.vault.on("delete", (file) => {
        if (!(file instanceof TFile)) return;
        const known = this.pathToCruid.get(file.path);
        if (!known) return;
        this.pathToCruid.delete(file.path);
        this.cruidToFile.delete(known);
        this.notify();
      });
      this.eventRefs.push({ target: "vault", ref: deleteRef });
    }
  }

  dispose(): void {
    if (!this.started) return;
    this.started = false;
    for (const { target, ref } of this.eventRefs) {
      if (target === "metadata") {
        this.app.metadataCache?.offref?.(ref);
      } else {
        this.app.vault?.offref?.(ref);
      }
    }
    this.eventRefs = [];
    this.cruidToFile.clear();
    this.pathToCruid.clear();
    this.listeners.clear();
  }

  getFileByCruid(cruid: string): TFile | undefined {
    return this.cruidToFile.get(cruid);
  }

  getCruidByPath(filePath: string): string | undefined {
    return this.pathToCruid.get(normalizePath(filePath));
  }

  register(cruid: string, file: TFile): void {
    const normalized = normalizePath(file.path);
    const previous = this.pathToCruid.get(normalized);
    if (previous && previous !== cruid) {
      this.cruidToFile.delete(previous);
    }
    this.pathToCruid.set(normalized, cruid);
    this.cruidToFile.set(cruid, file);
    this.notify();
  }

  entries(): Array<{ cruid: string; file: TFile }> {
    return Array.from(this.cruidToFile.entries()).map(([cruid, file]) => ({ cruid, file }));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private upsertFromCache(file: TFile): boolean {
    const normalized = normalizePath(file.path);
    const rawCruid: unknown = this.app.metadataCache?.getFileCache?.(file)?.frontmatter?.cruid;
    const cruid = typeof rawCruid === "string" && rawCruid.trim() ? rawCruid.trim() : undefined;
    const previous = this.pathToCruid.get(normalized);

    if (!cruid) {
      if (!previous) return false;
      this.pathToCruid.delete(normalized);
      this.cruidToFile.delete(previous);
      return true;
    }

    if (previous === cruid && this.cruidToFile.get(cruid) === file) return false;
    if (previous && previous !== cruid) {
      this.cruidToFile.delete(previous);
    }
    this.pathToCruid.set(normalized, cruid);
    this.cruidToFile.set(cruid, file);
    return true;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // 隔离订阅者异常，避免影响 Obsidian 事件循环。
      }
    }
  }
}

export class NotesStore implements INotesStore {
  private readonly index: CruidIndex;

  constructor(
    private readonly app: App,
    private readonly logger?: ILogger,
  ) {
    this.index = new CruidIndex(app);
  }

  start(): void {
    this.index.start();
  }

  dispose(): void {
    this.index.dispose();
  }

  getFileByCruid(cruid: string): TFile | undefined {
    return this.index.getFileByCruid(cruid);
  }

  getCruidByPath(filePath: string): string | undefined {
    return this.index.getCruidByPath(filePath);
  }

  listKnowledgeFiles(type?: CRType): Array<{ cruid: string; file: TFile; frontmatter: CRFrontmatter }> {
    const out: Array<{ cruid: string; file: TFile; frontmatter: CRFrontmatter }> = [];
    for (const { cruid, file } of this.index.entries()) {
      const rawFm: unknown = this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
      const frontmatter = validateCRFrontmatter(rawFm);
      if (!frontmatter) continue;
      if (type && frontmatter.type !== type) continue;
      out.push({ cruid, file, frontmatter });
    }
    return out;
  }

  async readFrontmatter(file: TFile): Promise<Result<CRFrontmatter>> {
    let raw: string;
    try {
      raw = await this.app.vault.cachedRead(file);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `读取笔记失败: ${file.path}`, error);
    }
    const parsed = this.parseRawFrontmatter(raw, file.path);
    return parsed.ok ? ok(parsed.value.frontmatter) : parsed;
  }

  async readNote(file: TFile): Promise<Result<{ frontmatter: CRFrontmatter; body: string; raw: string }>> {
    let raw: string;
    try {
      raw = await this.app.vault.cachedRead(file);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `读取笔记失败: ${file.path}`, error);
    }
    const parsed = this.parseRawFrontmatter(raw, file.path);
    if (!parsed.ok) return parsed;
    return ok({ frontmatter: parsed.value.frontmatter, body: parsed.value.body, raw });
  }

  async createSeedNote(
    concept: ConfirmedConcept,
    scheme: DirectoryScheme,
  ): Promise<Result<{ file: TFile; frontmatter: CRFrontmatter }>> {
    const displayName = formatConceptName(concept.name);
    if (!displayName) {
      return err("E101_INVALID_INPUT", "概念名称不能为空");
    }

    const rawPath = concept.targetPath?.trim()
      ? concept.targetPath.trim()
      : `${scheme[concept.type]}/${sanitizeFileName(displayName)}.md`;
    const targetPath = normalizePath(rawPath.endsWith(".md") ? rawPath : `${rawPath}.md`);
    if (!targetPath || targetPath === ".md") {
      return err("E101_INVALID_INPUT", `目标路径无效: ${rawPath}`);
    }

    if (this.app.vault.getAbstractFileByPath(targetPath)) {
      return err("E302_FILE_ALREADY_EXISTS", `笔记已存在，拒绝覆盖: ${targetPath}`);
    }

    const parentDir = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
    if (parentDir) {
      const folderResult = await this.ensureFolder(parentDir);
      if (!folderResult.ok) return folderResult;
    }

    const now = formatCRTimestamp();
    const frontmatter: CRFrontmatter = {
      cruid: generateUuid(),
      type: concept.type,
      name: displayName,
      status: "seed",
      created: now,
      updated: now,
      aliases: [],
      tags: [],
      parents: normalizeParents(concept.parents),
    };

    const content = `${formatFrontmatterHeader(frontmatter as unknown as Record<string, unknown>, "\n")}\n# ${displayName}\n\n`;
    try {
      const file = await this.app.vault.create(targetPath, content);
      this.index.register(frontmatter.cruid, file);
      this.logger?.info("NotesStore", "已创建种子笔记", { path: targetPath, type: concept.type, cruid: frontmatter.cruid });
      return ok({ file, frontmatter });
    } catch (error) {
      if (isAlreadyExistsError(error)) {
        return err("E302_FILE_ALREADY_EXISTS", `笔记已存在，拒绝覆盖: ${targetPath}`, error);
      }
      return err("E303_STORAGE_ERROR", `创建笔记失败: ${targetPath}`, error);
    }
  }

  async updateFrontmatter(file: TFile, updater: (fm: Record<string, unknown>) => void): Promise<Result<void>> {
    try {
      if (typeof this.app.fileManager?.processFrontMatter === "function") {
        await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
          updater(fm);
        });
        return ok(undefined);
      }

      // 在未 mock processFrontMatter 的测试环境中回退到 vault.process + parseYaml/stringifyYaml。
      let parseFailed = false;
      await this.app.vault.process(file, (current) => {
        const parts = splitFrontmatter(current);
        if (!parts) {
          parseFailed = true;
          return current;
        }
        const parsed = parseYaml(parts.yaml);
        const record = isRecord(parsed) ? { ...parsed } : {};
        updater(record);
        return `${formatFrontmatterHeader(record, parts.eol)}${parts.body}`;
      });
      return parseFailed
        ? err("E101_INVALID_INPUT", `笔记缺少有效 frontmatter: ${file.path}`)
        : ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `更新 frontmatter 失败: ${file.path}`, error);
    }
  }

  async replaceIfUnchanged(path: string, expectedRaw: string, nextRaw: string): Promise<"updated" | "conflict" | "missing"> {
    const target = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(target instanceof TFile)) return "missing";

    let outcome: "updated" | "conflict" = "conflict";
    await this.app.vault.process(target, (current) => {
      // 允许恢复时重试已落盘的目标内容，但不覆盖任何外部改动。
      if (current !== expectedRaw && current !== nextRaw) return current;
      outcome = "updated";
      return nextRaw;
    });
    return outcome;
  }

  async writeVerifiedReport(file: TFile, reportBlock: string): Promise<Result<void>> {
    const marked = `${VERIFY_START}\n${reportBlock.trim()}\n${VERIFY_END}`;
    const now = formatCRTimestamp();
    try {
      await this.app.vault.process(file, (current) => {
        const eol = current.includes("\r\n") ? "\r\n" : "\n";
        const normalizedMarked = marked.replace(/\r?\n/g, eol);
        const startIdx = current.indexOf(VERIFY_START);
        const endIdx = startIdx >= 0 ? current.indexOf(VERIFY_END, startIdx + VERIFY_START.length) : -1;

        const withReport = startIdx >= 0 && endIdx >= 0
          ? `${current.slice(0, startIdx)}${normalizedMarked}${current.slice(endIdx + VERIFY_END.length)}`
          : `${current}${current.endsWith(eol) ? eol : `${eol}${eol}`}${normalizedMarked}${eol}`;

        const parts = splitFrontmatter(withReport);
        if (!parts) return withReport;
        const parsed = parseYaml(parts.yaml);
        if (!isRecord(parsed)) return withReport;
        const nextFm: Record<string, unknown> = {
          ...parsed,
          status: "evergreen",
          updated: now,
        };
        return `${formatFrontmatterHeader(nextFm, parts.eol)}${parts.body}`;
      });
      return ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `写入核查报告失败: ${file.path}`, error);
    }
  }

  async markEvergreen(file: TFile): Promise<Result<void>> {
    const now = formatCRTimestamp();
    return this.updateFrontmatter(file, (fm) => {
      fm.status = "evergreen";
      fm.updated = now;
    });
  }

  async trashFile(file: TFile): Promise<Result<void>> {
    try {
      if (typeof this.app.fileManager?.trashFile === "function") {
        await this.app.fileManager.trashFile(file);
      } else {
        await this.app.vault.trash(file, false);
      }
      return ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `移入回收站失败: ${file.path}`, error);
    }
  }

  subscribeChange(listener: () => void): () => void {
    return this.index.subscribe(listener);
  }

  private parseRawFrontmatter(raw: string, filePath: string): Result<{ frontmatter: CRFrontmatter; body: string }> {
    const parts = splitFrontmatter(raw);
    if (!parts) return err("E101_INVALID_INPUT", `笔记缺少 frontmatter: ${filePath}`);
    let parsed: unknown;
    try {
      parsed = parseYaml(parts.yaml);
    } catch (error) {
      return err("E101_INVALID_INPUT", `frontmatter YAML 解析失败: ${filePath}`, error);
    }
    const frontmatter = validateCRFrontmatter(parsed);
    if (!frontmatter) {
      return err("E101_INVALID_INPUT", `frontmatter 缺少必填字段或值无效: ${filePath}`);
    }
    return ok({ frontmatter, body: parts.body.replace(/\r\n/g, "\n") });
  }

  private async ensureFolder(folderPath: string): Promise<Result<void>> {
    const segments = normalizePath(folderPath).split("/").filter(Boolean);
    let current = "";
    try {
      for (const segment of segments) {
        current = current ? `${current}/${segment}` : segment;
        const existing = this.app.vault.getAbstractFileByPath(current);
        if (existing) {
          if (existing instanceof TFile) {
            return err("E303_STORAGE_ERROR", `路径不是目录: ${current}`);
          }
          continue;
        }
        try {
          if (typeof this.app.vault.createFolder === "function") {
            await this.app.vault.createFolder(current);
          } else {
            await this.app.vault.adapter.mkdir(current);
          }
        } catch (error) {
          if (!isAlreadyExistsError(error)) throw error;
        }
      }
      return ok(undefined);
    } catch (error) {
      return err("E303_STORAGE_ERROR", `创建目录失败: ${folderPath}`, error);
    }
  }
}
