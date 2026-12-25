/**
 * 运行数据备份与重置
 * 仅备份设置与插件 data/（排除 backups/），校验通过后再清理活动运行文件。
 * 绝不触碰 Vault Markdown 笔记或提示词模板。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Vault } from "obsidian";
import type { PluginSettings, Result } from "../shared/types";
import { err, ok } from "../shared/utils";

const ACTIVE_RUNTIME_FILES = [
  "vectors.bin",
  "vectors-meta.json",
  "duplicate-pairs.json",
  "queue-state.json",
  "duplicate-merge-operations.json",
] as const;

const ACTIVE_RUNTIME_DIRS = [
  "workflows",
  "cards",
  "merge-drafts",
  "vectors",
] as const;

export interface BackupResetResult {
  backupDir: string;
  backedUpFiles: string[];
  removedPaths: string[];
}

function makeTimestamp(date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${pad(date.getUTCMilliseconds(), 3)}`;
}

async function listDataFiles(dataDir: string, currentDir = dataDir, backupsRoot = path.join(dataDir, "backups")): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "ENOENT") return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (full === backupsRoot || full.startsWith(`${backupsRoot}${path.sep}`)) continue;
    if (entry.isDirectory()) {
      out.push(...(await listDataFiles(dataDir, full, backupsRoot)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function copyAndVerify(from: string, to: string): Promise<void> {
  const srcBytes = await fs.readFile(from);
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.writeFile(to, srcBytes);
  const dstBytes = await fs.readFile(to);
  if (!srcBytes.equals(dstBytes)) {
    throw new Error(`备份校验失败: ${to}`);
  }
}

export async function backupAndResetData(
  _vault: Vault | null,
  pluginDir: string,
  settings: PluginSettings,
): Promise<Result<BackupResetResult>> {
  const dataDir = path.join(pluginDir, "data");
  const timestamp = makeTimestamp();
  const backupDir = path.join(dataDir, "backups", timestamp);

  try {
    await fs.mkdir(backupDir, { recursive: true });

    const settingsPayload = JSON.stringify(settings, null, 2);
    const settingsBackupPath = path.join(backupDir, "settings.json");
    await fs.writeFile(settingsBackupPath, settingsPayload, "utf8");
    const confirmedSettings = await fs.readFile(settingsBackupPath, "utf8");
    if (confirmedSettings !== settingsPayload) {
      return err("E303_STORAGE_ERROR", "设置备份校验失败；原运行数据未清理");
    }

    const runtimeFiles = await listDataFiles(dataDir);
    const backedUpFiles: string[] = [];
    for (const src of runtimeFiles) {
      const rel = path.relative(dataDir, src);
      const dst = path.join(backupDir, "runtime", rel);
      await copyAndVerify(src, dst);
      backedUpFiles.push(rel.replace(/\\/g, "/"));
    }

    const manifest = {
      version: 1,
      timestamp,
      files: backedUpFiles,
    };
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifestText = JSON.stringify(manifest, null, 2);
    await fs.writeFile(manifestPath, manifestText, "utf8");
    if ((await fs.readFile(manifestPath, "utf8")) !== manifestText) {
      return err("E303_STORAGE_ERROR", "备份清单校验失败；原运行数据未清理");
    }

    const removedPaths: string[] = [];
    for (const rel of ACTIVE_RUNTIME_FILES) {
      const target = path.join(dataDir, rel);
      try {
        await fs.access(target);
      } catch {
        continue;
      }
      await fs.rm(target, { force: true });
      removedPaths.push(rel);
    }
    for (const rel of ACTIVE_RUNTIME_DIRS) {
      const target = path.join(dataDir, rel);
      try {
        await fs.access(target);
      } catch {
        continue;
      }
      await fs.rm(target, { recursive: true, force: true });
      removedPaths.push(rel);
    }

    return ok({ backupDir, backedUpFiles, removedPaths });
  } catch (error) {
    return err("E303_STORAGE_ERROR", "备份并重置运行数据失败", error);
  }
}
