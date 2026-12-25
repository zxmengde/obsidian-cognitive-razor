/**
 * 结构化 JSONL 日志器
 * 将日志异步缓冲写入 <pluginDir>/data/app.log，支持级别过滤、密钥脱敏与超过 5 MB 自动轮转。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ILogger, LogLevel } from "../shared/types";
import { sanitizeSecret } from "../shared/utils";

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const FLUSH_DELAY_MS = 25;
const MAX_CONTEXT_DEPTH = 8;

const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: Number.POSITIVE_INFINITY,
};

interface LogRecord {
  ts: string;
  level: Exclude<LogLevel, "silent">;
  module: string;
  message: string;
  context?: Record<string, unknown>;
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  // 单数 token 视为密钥，保留 inputTokens / tokensUsed / maxTokens 等统计字段。
  return (
    normalized.includes("apikey") ||
    normalized.includes("authorization") ||
    normalized.includes("password") ||
    normalized.includes("secret") ||
    normalized === "token" ||
    normalized.endsWith("token")
  );
}

function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[REDACTED_URL]";
  }
}

function sanitizeText(raw: string): string {
  let out = sanitizeSecret(raw);
  out = out
    .replace(/\b(apikey|api_key|token|secret|authorization|password)\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:sk|tvly(?:-[a-z]+)?)-[A-Za-z0-9_-]{12,}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => sanitizeUrl(match));
  return out;
}

function sanitizeValue(value: unknown, seen: Set<object>, depth: number): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return String(value);
  }
  if (depth >= MAX_CONTEXT_DEPTH) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen, depth + 1));
    }
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) {
      return {
        name: value.name,
        message: sanitizeText(value.message),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? "[REDACTED]" : sanitizeValue(v, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeLogContext(context: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(context, new Set<object>(), 0) as Record<string, unknown>;
}

function formatError(error: unknown): LogRecord["error"] | undefined {
  if (error === undefined || error === null) return undefined;
  if (error instanceof Error) {
    return {
      name: error.name,
      message: sanitizeText(error.message),
      ...(error.stack ? { stack: sanitizeText(error.stack) } : {}),
    };
  }
  const text = typeof error === "string" ? error : safeStringify(error);
  return {
    name: "Error",
    message: sanitizeText(text),
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(sanitizeValue(value, new Set<object>(), 0));
  } catch {
    return String(value);
  }
}

export interface LoggerOptions {
  level?: LogLevel;
  maxBytes?: number;
  flushDelayMs?: number;
}

export class Logger implements ILogger {
  private readonly logPath: string;
  private readonly maxBytes: number;
  private readonly flushDelayMs: number;
  private level: LogLevel;
  private buffer: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly pluginDir: string, options: LoggerOptions | LogLevel = {}) {
    const resolved = typeof options === "string" ? { level: options } : options;
    this.logPath = pluginDir ? path.join(pluginDir, "data", "app.log") : "";
    this.level = resolved.level ?? "info";
    this.maxBytes = resolved.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.flushDelayMs = resolved.flushDelayMs ?? FLUSH_DELAY_MS;
  }

  getLogPath(): string {
    return this.logPath;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  debug(module: string, message: string, context?: Record<string, unknown>): void {
    this.emit("debug", module, message, undefined, context);
  }

  info(module: string, message: string, context?: Record<string, unknown>): void {
    this.emit("info", module, message, undefined, context);
  }

  warn(module: string, message: string, context?: Record<string, unknown>): void {
    this.emit("warn", module, message, undefined, context);
  }

  error(module: string, message: string, error?: unknown, context?: Record<string, unknown>): void {
    this.emit("error", module, message, error, context);
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.drainBuffer();
    await this.writeChain;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.flush();
  }

  private shouldLog(level: Exclude<LogLevel, "silent">): boolean {
    if (this.disposed) return false;
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.level];
  }

  private emit(
    level: Exclude<LogLevel, "silent">,
    module: string,
    message: string,
    error?: unknown,
    context?: Record<string, unknown>,
  ): void {
    if (!this.shouldLog(level) || !this.logPath) return;

    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      module: sanitizeText(module),
      message: sanitizeText(message),
    };
    if (context && Object.keys(context).length > 0) {
      record.context = sanitizeLogContext(context);
    }
    const formattedError = formatError(error);
    if (formattedError) {
      record.error = formattedError;
    }

    try {
      this.buffer.push(`${JSON.stringify(record)}\n`);
    } catch {
      return;
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    if (this.flushDelayMs <= 0) {
      this.drainBuffer();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.drainBuffer();
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  private drainBuffer(): void {
    if (this.buffer.length === 0 || !this.logPath) return;
    const chunk = this.buffer.join("");
    this.buffer = [];
    this.writeChain = this.writeChain
      .then(() => this.appendChunk(chunk))
      .catch(() => {
        // 日志写入失败不应影响业务流程。
      });
  }

  private async appendChunk(chunk: string): Promise<void> {
    if (!this.logPath) return;
    await fs.mkdir(path.dirname(this.logPath), { recursive: true });
    await this.rotateIfNeeded(Buffer.byteLength(chunk, "utf8"));
    await fs.appendFile(this.logPath, chunk, "utf8");
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    if (this.maxBytes <= 0) return;
    try {
      const stat = await fs.stat(this.logPath);
      if (stat.size + incomingBytes <= this.maxBytes) return;
      const rotated = `${this.logPath}.1`;
      await fs.rm(rotated, { force: true });
      await fs.rename(this.logPath, rotated);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "ENOENT") {
        // 轮转失败时继续尝试追加，避免静默丢弃错误记录。
      }
    }
  }
}
