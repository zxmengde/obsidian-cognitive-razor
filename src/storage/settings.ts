/**
 * 设置持久化存储（无 ajv 手写校验，100% 兼容 v1 data.json）
 * - 保留根对象与 Provider 上的未知字段，避免升级或保存时静默丢失用户数据。
 * - data.json 损坏或无法读取时返回 E303_STORAGE_ERROR 并保留内存安全默认值，绝不覆盖磁盘文件。
 * - 导出公共设置时剥离所有 Provider 的 apiKey。
 */

import type { Plugin } from "obsidian";
import {
  CR_TYPES,
  DEFAULT_MODEL_CAPABILITIES,
  SERVICE_TIERS,
  createDefaultSettings,
} from "../shared/types";
import type {
  DirectoryScheme,
  EmbeddingApiFormat,
  ILogger,
  ISettingsStore,
  LogLevel,
  ModelCapabilities,
  ModelParameterOverrides,
  ModelParameters,
  PluginSettings,
  ProviderApiFormat,
  ProviderConfig,
  Result,
  ServiceTier,
  TaskModelConfig,
  TaskType,
} from "../shared/types";
import { err, ok } from "../shared/utils";

const TASK_TYPES: readonly TaskType[] = ["define", "tag", "write", "index", "verify", "merge", "cards"];
const API_FORMATS: ReadonlySet<string> = new Set<ProviderApiFormat>([
  "openai-chat-completions",
  "openai-responses",
  "gemini-generative-language",
  "anthropic-messages",
  "disabled",
]);
const EMBEDDING_FORMATS: ReadonlySet<string> = new Set<EmbeddingApiFormat>(["openai-embeddings", "disabled"]);
const LOG_LEVELS: ReadonlySet<string> = new Set<LogLevel>(["debug", "info", "warn", "error", "silent"]);
const SERVICE_TIER_SET: ReadonlySet<string> = new Set<ServiceTier>(SERVICE_TIERS);
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const ALLOWED_PARAM_KEYS: ReadonlySet<string> = new Set([
  "temperature",
  "topP",
  "reasoning_effort",
  "thinkingLevel",
  "thinkingBudget",
  "serviceTier",
  "maxTokens",
  "embeddingDimension",
]);

const KNOWN_ROOT_KEYS: ReadonlySet<string> = new Set([
  "directoryScheme",
  "enableSemanticIndexing",
  "enableDuplicateDetection",
  "similarityThreshold",
  "concurrency",
  "taskTimeoutMs",
  "logLevel",
  "enableAutoVerify",
  "verifyReportPresentation",
  "queueDefaultFilter",
  "queuePageSize",
  "providers",
  "defaultProviderId",
  "cardsSourceRoot",
  "cardsTargetRoot",
  "taskModels",
  "providerTimeoutMs",
  "providerMaxAttempts",
  "enableStreamingKeepalive",
  "streamingTransport",
]);

const KNOWN_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "apiKey",
  "baseUrl",
  "apiFormat",
  "embeddingApiFormat",
  "defaultChatModel",
  "defaultEmbedModel",
  "enabled",
  "capabilities",
  "parameters",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (RESERVED_KEYS.has(k)) continue;
    out[k] = cloneValue(v);
  }
  return out as T;
}

function copyExtraFields(source: Record<string, unknown>, knownKeys: ReadonlySet<string>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (knownKeys.has(key) || RESERVED_KEYS.has(key)) continue;
    extras[key] = cloneValue(value);
  }
  return extras;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function isValidProviderId(id: string): boolean {
  return id.length > 0 && id === id.trim() && !RESERVED_KEYS.has(id.toLowerCase()) && !hasControlChar(id);
}

function isSafeRelativeDir(value: string): boolean {
  if (!value || value.includes("\\") || value.includes("\0") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function checkNumber(value: unknown, field: string, min: number, max: number, integer = false): Result<number> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return err("E101_INVALID_INPUT", `${field} 必须是有效数字`);
  }
  if (integer && !Number.isSafeInteger(value)) {
    return err("E101_INVALID_INPUT", `${field} 必须是整数`);
  }
  if (value < min || value > max) {
    return err("E101_INVALID_INPUT", `${field} 必须在 ${min} 到 ${max} 之间`);
  }
  return ok(value);
}

function checkBoolean(value: unknown, field: string): Result<boolean> {
  return typeof value === "boolean" ? ok(value) : err("E101_INVALID_INPUT", `${field} 必须是布尔值`);
}

function checkEnum<T extends string | number>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  field: string,
  strict: boolean,
): Result<T> {
  if (allowed.some((item) => item === value)) return ok(value as T);
  if (!strict) return ok(fallback);
  return err("E101_INVALID_INPUT", `${field} 无效`);
}

function normalizeCapabilities(raw: unknown, field: string, partial: boolean): Result<Partial<ModelCapabilities>> {
  if (raw === undefined) return ok(partial ? {} : { ...DEFAULT_MODEL_CAPABILITIES });
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", `${field} 必须是对象`);

  const out: Partial<ModelCapabilities> = {};
  for (const key of ["temperature", "topP", "reasoning", "nativeWebSearch", "promptCaching", "responseContinuation"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") return err("E101_INVALID_INPUT", `${field}.${key} 必须是布尔值`);
    out[key] = raw[key];
  }
  if (raw.promptCacheMode !== undefined) {
    if (raw.promptCacheMode !== "implicit" && raw.promptCacheMode !== "explicit") {
      return err("E101_INVALID_INPUT", `${field}.promptCacheMode 无效`);
    }
    out.promptCacheMode = raw.promptCacheMode;
  }
  if (raw.promptCacheTtl !== undefined) {
    if (raw.promptCacheTtl !== "30m") {
      return err("E101_INVALID_INPUT", `${field}.promptCacheTtl 无效`);
    }
    out.promptCacheTtl = raw.promptCacheTtl;
  }
  return ok(partial ? out : { ...DEFAULT_MODEL_CAPABILITIES, ...out });
}

function normalizeParameterValue(key: string, value: unknown, field: string): Result<unknown> {
  if (key === "temperature") return checkNumber(value, `${field}.${key}`, 0, 2);
  if (key === "topP") return checkNumber(value, `${field}.${key}`, 0, 1);
  if (key === "maxTokens" || key === "embeddingDimension" || key === "thinkingBudget") {
    return checkNumber(value, `${field}.${key}`, 1, Number.MAX_SAFE_INTEGER, true);
  }
  if (key === "reasoning_effort" || key === "thinkingLevel") {
    if (typeof value !== "string" || !value.trim()) return err("E101_INVALID_INPUT", `${field}.${key} 无效`);
    return ok(value.trim());
  }
  if (key === "serviceTier") {
    const tier = typeof value === "string" ? value.trim() : value;
    if (typeof tier !== "string" || !SERVICE_TIER_SET.has(tier)) {
      return err("E101_INVALID_INPUT", `${field}.${key} 无效`);
    }
    return ok(tier);
  }
  return err("E101_INVALID_INPUT", `${field}.${key} 不支持`);
}

function normalizeProviderParameters(raw: unknown, field: string): Result<ModelParameters | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", `${field} 必须是对象`);

  const out: ModelParameters = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || !ALLOWED_PARAM_KEYS.has(key)) continue;
    const checked = normalizeParameterValue(key, value, field);
    if (!checked.ok) return checked;
    (out as Record<string, unknown>)[key] = checked.value;
  }
  return ok(Object.keys(out).length > 0 ? out : undefined);
}

function normalizeParameterOverrides(raw: unknown, field: string): Result<ModelParameterOverrides | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", `${field} 必须是对象`);

  const out: ModelParameterOverrides = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_PARAM_KEYS.has(key)) return err("E101_INVALID_INPUT", `${field}.${key} 不支持`);
    if (value === undefined) continue;
    if (value === null) {
      (out as Record<string, unknown>)[key] = null;
      continue;
    }
    const checked = normalizeParameterValue(key, value, field);
    if (!checked.ok) return checked;
    (out as Record<string, unknown>)[key] = checked.value;
  }
  return ok(Object.keys(out).length > 0 ? out : undefined);
}

function normalizeBaseUrl(value: unknown, id: string): Result<string | undefined> {
  if (value === undefined || value === "") return ok(undefined);
  if (typeof value !== "string") return err("E101_INVALID_INPUT", `Provider ${id}.baseUrl 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) return ok(undefined);
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return err("E101_INVALID_INPUT", `Provider ${id}.baseUrl 必须使用 HTTP 或 HTTPS`);
    }
  } catch {
    return err("E101_INVALID_INPUT", `Provider ${id}.baseUrl 不是有效 URL`);
  }
  return ok(trimmed.replace(/\/+$/, ""));
}

function normalizeProvider(raw: unknown, id: string): Result<ProviderConfig> {
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", `Provider ${id} 必须是对象`);
  if (
    typeof raw.apiKey !== "string" ||
    typeof raw.defaultChatModel !== "string" ||
    typeof raw.defaultEmbedModel !== "string"
  ) {
    return err("E101_INVALID_INPUT", `Provider ${id} 的密钥和模型必须是字符串`);
  }
  if (typeof raw.apiFormat !== "string" || !API_FORMATS.has(raw.apiFormat)) {
    return err("E101_INVALID_INPUT", `Provider ${id} 的聊天协议无效`);
  }
  if (typeof raw.embeddingApiFormat !== "string" || !EMBEDDING_FORMATS.has(raw.embeddingApiFormat)) {
    return err("E101_INVALID_INPUT", `Provider ${id} 的嵌入协议无效`);
  }
  if (raw.apiFormat === "disabled" && raw.embeddingApiFormat === "disabled") {
    return err("E101_INVALID_INPUT", `Provider ${id} 必须至少启用聊天或嵌入能力`);
  }
  if (typeof raw.enabled !== "boolean") {
    return err("E101_INVALID_INPUT", `Provider ${id}.enabled 必须是布尔值`);
  }

  const baseUrl = normalizeBaseUrl(raw.baseUrl, id);
  if (!baseUrl.ok) return baseUrl;
  const capabilities = normalizeCapabilities(raw.capabilities, `providers.${id}.capabilities`, false);
  if (!capabilities.ok) return capabilities;
  const parameters = normalizeProviderParameters(raw.parameters, `providers.${id}.parameters`);
  if (!parameters.ok) return parameters;

  const extras = copyExtraFields(raw, KNOWN_PROVIDER_KEYS);
  const apiFormat = raw.apiFormat as ProviderApiFormat;
  const embeddingApiFormat = raw.embeddingApiFormat as EmbeddingApiFormat;
  const normalized: ProviderConfig = {
    ...extras,
    apiKey: raw.apiKey.trim(),
    apiFormat,
    embeddingApiFormat,
    defaultChatModel: apiFormat === "disabled" ? "" : raw.defaultChatModel.trim(),
    defaultEmbedModel: embeddingApiFormat === "disabled" ? "" : raw.defaultEmbedModel.trim(),
    enabled: raw.enabled,
    capabilities: capabilities.value,
    ...(parameters.value ? { parameters: parameters.value } : {}),
    ...(baseUrl.value ? { baseUrl: baseUrl.value } : {}),
  };
  return ok(normalized);
}

function normalizeDirectoryScheme(raw: unknown, defaults: DirectoryScheme, strict: boolean): Result<DirectoryScheme> {
  if (raw === undefined && !strict) return ok({ ...defaults });
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", "directoryScheme 必须是对象");

  const out = {} as DirectoryScheme;
  for (const type of CR_TYPES) {
    const value = raw[type] ?? (strict ? undefined : defaults[type]);
    if (typeof value !== "string" || !isSafeRelativeDir(value.trim())) {
      return err("E101_INVALID_INPUT", `directoryScheme.${type} 必须是 Vault 内的相对目录`);
    }
    out[type] = value.trim();
  }
  return ok(out);
}

function normalizeTaskModels(raw: unknown, strict: boolean): Result<Record<TaskType, TaskModelConfig>> {
  if (raw === undefined && !strict) return ok(createDefaultSettings().taskModels);
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", "taskModels 必须是对象");

  const out = {} as Record<TaskType, TaskModelConfig>;
  for (const taskType of TASK_TYPES) {
    const entry = raw[taskType];
    if (entry === undefined && !strict) {
      out[taskType] = { providerId: "", model: "" };
      continue;
    }
    if (!isRecord(entry) || typeof entry.providerId !== "string" || typeof entry.model !== "string") {
      return err("E101_INVALID_INPUT", `taskModels.${taskType} 必须包含字符串 providerId 和 model`);
    }
    const capabilities = normalizeCapabilities(entry.capabilities, `taskModels.${taskType}.capabilities`, true);
    if (!capabilities.ok) return capabilities;
    const parameters = normalizeParameterOverrides(entry.parameters, `taskModels.${taskType}.parameters`);
    if (!parameters.ok) return parameters;
    const config: TaskModelConfig = {
      providerId: entry.providerId,
      model: entry.model.trim(),
    };
    if (Object.keys(capabilities.value).length > 0) config.capabilities = capabilities.value;
    if (parameters.value) config.parameters = parameters.value;
    out[taskType] = config;
  }
  return ok(out);
}

export function normalizeSettings(raw: unknown, strict = false): Result<PluginSettings> {
  if (!isRecord(raw)) return err("E101_INVALID_INPUT", "设置必须是对象");

  const defaults = createDefaultSettings();
  const directoryScheme = normalizeDirectoryScheme(raw.directoryScheme, defaults.directoryScheme, strict);
  if (!directoryScheme.ok) return directoryScheme;

  const cardsSourceRootRaw = raw.cardsSourceRoot ?? defaults.cardsSourceRoot;
  const cardsTargetRootRaw = raw.cardsTargetRoot ?? defaults.cardsTargetRoot;
  if (typeof cardsSourceRootRaw !== "string" || !isSafeRelativeDir(cardsSourceRootRaw.trim()) || cardsSourceRootRaw.includes(":") || hasControlChar(cardsSourceRootRaw)) {
    return err("E101_INVALID_INPUT", "cardsSourceRoot 必须是 Vault 内的相对目录");
  }
  if (typeof cardsTargetRootRaw !== "string" || !isSafeRelativeDir(cardsTargetRootRaw.trim()) || cardsTargetRootRaw.includes(":") || hasControlChar(cardsTargetRootRaw)) {
    return err("E101_INVALID_INPUT", "cardsTargetRoot 必须是 Vault 内的相对目录");
  }

  const rawProviders = raw.providers ?? (strict ? undefined : {});
  if (!isRecord(rawProviders)) return err("E101_INVALID_INPUT", "providers 必须是对象");
  const providers: Record<string, ProviderConfig> = {};
  for (const [id, value] of Object.entries(rawProviders)) {
    if (!isValidProviderId(id)) {
      return err("E101_INVALID_INPUT", `Provider ID 无效: ${id}`);
    }
    const normalized = normalizeProvider(value, id);
    if (!normalized.ok) return normalized;
    providers[id] = normalized.value;
  }

  const defaultProviderId = raw.defaultProviderId ?? (strict ? undefined : "");
  if (typeof defaultProviderId !== "string") {
    return err("E101_INVALID_INPUT", "defaultProviderId 必须是字符串");
  }
  if (defaultProviderId && !Object.hasOwn(providers, defaultProviderId)) {
    return err("E311_NOT_FOUND", `默认 Provider 不存在: ${defaultProviderId}`);
  }

  const taskModels = normalizeTaskModels(raw.taskModels, strict);
  if (!taskModels.ok) return taskModels;
  for (const taskType of TASK_TYPES) {
    const providerId = taskModels.value[taskType].providerId;
    if (providerId && !Object.hasOwn(providers, providerId)) {
      return err("E311_NOT_FOUND", `任务 ${taskType} 引用了不存在的 Provider: ${providerId}`);
    }
  }

  const similarityThreshold = checkNumber(raw.similarityThreshold ?? defaults.similarityThreshold, "similarityThreshold", 0, 1);
  if (!similarityThreshold.ok) return similarityThreshold;
  const concurrency = checkNumber(raw.concurrency ?? defaults.concurrency, "concurrency", 1, 10, true);
  if (!concurrency.ok) return concurrency;
  const taskTimeoutMs = checkNumber(raw.taskTimeoutMs ?? defaults.taskTimeoutMs, "taskTimeoutMs", 30_000, 3_600_000, true);
  if (!taskTimeoutMs.ok) return taskTimeoutMs;
  const providerTimeoutMs = checkNumber(raw.providerTimeoutMs ?? defaults.providerTimeoutMs, "providerTimeoutMs", 10_000, 3_600_000, true);
  if (!providerTimeoutMs.ok) return providerTimeoutMs;
  const providerMaxAttempts = checkNumber(raw.providerMaxAttempts ?? defaults.providerMaxAttempts, "providerMaxAttempts", 1, 3, true);
  if (!providerMaxAttempts.ok) return providerMaxAttempts;

  const enableSemanticIndexing = checkBoolean(raw.enableSemanticIndexing ?? defaults.enableSemanticIndexing, "enableSemanticIndexing");
  if (!enableSemanticIndexing.ok) return enableSemanticIndexing;
  const enableDuplicateDetection = checkBoolean(raw.enableDuplicateDetection ?? defaults.enableDuplicateDetection, "enableDuplicateDetection");
  if (!enableDuplicateDetection.ok) return enableDuplicateDetection;
  const enableAutoVerify = checkBoolean(raw.enableAutoVerify ?? defaults.enableAutoVerify, "enableAutoVerify");
  if (!enableAutoVerify.ok) return enableAutoVerify;
  const enableStreamingKeepalive = checkBoolean(raw.enableStreamingKeepalive ?? defaults.enableStreamingKeepalive, "enableStreamingKeepalive");
  if (!enableStreamingKeepalive.ok) return enableStreamingKeepalive;

  const logLevel = raw.logLevel ?? defaults.logLevel;
  if (typeof logLevel !== "string" || !LOG_LEVELS.has(logLevel)) {
    return err("E101_INVALID_INPUT", "logLevel 必须是 debug、info、warn、error 或 silent");
  }

  const verifyReportPresentation = checkEnum(raw.verifyReportPresentation, ["expanded", "collapsed"] as const, defaults.verifyReportPresentation, "verifyReportPresentation", strict);
  if (!verifyReportPresentation.ok) return verifyReportPresentation;
  const queueDefaultFilter = checkEnum(raw.queueDefaultFilter, ["all", "active", "failed"] as const, defaults.queueDefaultFilter, "queueDefaultFilter", strict);
  if (!queueDefaultFilter.ok) return queueDefaultFilter;
  const queuePageSize = checkEnum(raw.queuePageSize, [25, 50, 100] as const, defaults.queuePageSize, "queuePageSize", strict);
  if (!queuePageSize.ok) return queuePageSize;
  const streamingTransport = checkEnum(raw.streamingTransport, ["node-http", "renderer-fetch"] as const, defaults.streamingTransport, "streamingTransport", strict);
  if (!streamingTransport.ok) return streamingTransport;

  const extras = copyExtraFields(raw, KNOWN_ROOT_KEYS);
  return ok({
    ...extras,
    directoryScheme: directoryScheme.value,
    enableSemanticIndexing: enableSemanticIndexing.value,
    enableDuplicateDetection: enableDuplicateDetection.value,
    similarityThreshold: similarityThreshold.value,
    concurrency: concurrency.value,
    taskTimeoutMs: taskTimeoutMs.value,
    logLevel: logLevel as LogLevel,
    enableAutoVerify: enableAutoVerify.value,
    verifyReportPresentation: verifyReportPresentation.value,
    queueDefaultFilter: queueDefaultFilter.value,
    queuePageSize: queuePageSize.value,
    providers,
    defaultProviderId,
    cardsSourceRoot: cardsSourceRootRaw.trim(),
    cardsTargetRoot: cardsTargetRootRaw.trim(),
    taskModels: taskModels.value,
    providerTimeoutMs: providerTimeoutMs.value,
    providerMaxAttempts: providerMaxAttempts.value,
    enableStreamingKeepalive: enableStreamingKeepalive.value,
    streamingTransport: streamingTransport.value,
  });
}

function cloneSettings(settings: PluginSettings): PluginSettings {
  return cloneValue(settings);
}

export class SettingsStore implements ISettingsStore {
  private settings: PluginSettings = createDefaultSettings();
  private readonly listeners = new Set<(settings: PluginSettings) => void>();
  private mutationQueue: Promise<void> = Promise.resolve();
  /** 当磁盘 data.json 损坏或不可读时阻止覆盖写回，直至成功重载或显式重置。 */
  private diskCorrupt = false;

  constructor(
    private readonly plugin: Pick<Plugin, "loadData" | "saveData">,
    private logger?: ILogger,
  ) {}

  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  getSettings(): PluginSettings {
    return cloneSettings(this.settings);
  }

  async loadSettings(): Promise<Result<PluginSettings>> {
    return this.enqueue(async () => {
      let raw: unknown;
      try {
        raw = await this.plugin.loadData();
      } catch (error) {
        this.diskCorrupt = true;
        this.logger?.error("SettingsStore", "读取 data.json 失败，已保留内存安全默认配置", error);
        return err("E303_STORAGE_ERROR", "设置文件无法读取或已损坏；已保留当前内存配置，未覆盖磁盘", error);
      }

      // Obsidian 在文件不存在时返回 null；文件损坏或不可读时返回 undefined。
      if (raw === null) {
        this.diskCorrupt = false;
        this.settings = createDefaultSettings();
        this.notify();
        return ok(cloneSettings(this.settings));
      }
      if (raw === undefined) {
        this.diskCorrupt = true;
        this.logger?.warn("SettingsStore", "data.json 不可读或不是有效 JSON，已保留内存配置");
        return err("E303_STORAGE_ERROR", "设置文件无法读取或不是有效 JSON；已保留当前内存配置，未覆盖磁盘");
      }

      const normalized = normalizeSettings(raw, false);
      if (!normalized.ok) {
        this.diskCorrupt = true;
        this.logger?.warn("SettingsStore", "data.json 校验未通过，未覆盖磁盘", { code: normalized.error.code, message: normalized.error.message });
        return err("E303_STORAGE_ERROR", `设置文件校验失败: ${normalized.error.message}`, normalized.error);
      }

      this.diskCorrupt = false;
      this.settings = normalized.value;
      this.notify();
      return ok(cloneSettings(this.settings));
    });
  }

  async updateSettings(patch: Partial<PluginSettings>): Promise<Result<PluginSettings>> {
    if (!isRecord(patch)) return err("E101_INVALID_INPUT", "设置更新必须是对象");
    return this.enqueue(async () => {
      const current = cloneSettings(this.settings);
      const merged: Record<string, unknown> = {
        ...current,
        ...cloneValue(patch),
      };
      if (patch.directoryScheme !== undefined) {
        if (!isRecord(patch.directoryScheme)) return err("E101_INVALID_INPUT", "directoryScheme 必须是对象");
        merged.directoryScheme = { ...current.directoryScheme, ...patch.directoryScheme };
      }
      if (patch.providers !== undefined) {
        if (!isRecord(patch.providers)) return err("E101_INVALID_INPUT", "providers 必须是对象");
        // providers 是完整集合映射，直接替换以支持删除与重命名服务。
        merged.providers = cloneValue(patch.providers);
      }
      if (patch.taskModels !== undefined) {
        if (!isRecord(patch.taskModels)) return err("E101_INVALID_INPUT", "taskModels 必须是对象");
        merged.taskModels = { ...current.taskModels, ...cloneValue(patch.taskModels) };
      }

      const normalized = normalizeSettings(merged, true);
      if (!normalized.ok) return normalized;
      return this.persist(normalized.value);
    });
  }

  async replaceSettings(next: PluginSettings): Promise<Result<PluginSettings>> {
    return this.enqueue(async () => {
      const normalized = normalizeSettings(next, true);
      if (!normalized.ok) return normalized;
      return this.persist(normalized.value);
    });
  }

  subscribe(listener: (settings: PluginSettings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  exportPublicSettings(): Record<string, unknown> {
    const exported = cloneSettings(this.settings) as Record<string, unknown>;
    const providers = exported.providers;
    if (isRecord(providers)) {
      for (const value of Object.values(providers)) {
        if (isRecord(value)) {
          value.apiKey = "";
        }
      }
    }
    return exported;
  }

  private enqueue<T>(operation: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 显式备份重置后解除磁盘损坏写保护并恢复默认设置。 */
  async resetToDefaults(): Promise<Result<PluginSettings>> {
    return this.enqueue(async () => {
      this.diskCorrupt = false;
      const defaults = createDefaultSettings();
      try {
        await this.plugin.saveData(defaults);
      } catch (error) {
        this.logger?.error("SettingsStore", "重置 data.json 失败", error);
        return err("E303_STORAGE_ERROR", "重置设置失败", error);
      }
      this.settings = defaults;
      this.notify();
      return ok(cloneSettings(this.settings));
    });
  }

  private async persist(next: PluginSettings): Promise<Result<PluginSettings>> {
    if (this.diskCorrupt) {
      return err("E303_STORAGE_ERROR", "磁盘上的 data.json 尚未修复，为防止数据丢失已阻止覆盖写入；请先修复或执行备份并重置");
    }
    if (JSON.stringify(this.settings) === JSON.stringify(next)) {
      return ok(cloneSettings(this.settings));
    }
    const snapshot = cloneSettings(next);
    try {
      await this.plugin.saveData(snapshot);
    } catch (error) {
      this.logger?.error("SettingsStore", "保存 data.json 失败", error);
      return err("E303_STORAGE_ERROR", "保存设置失败", error);
    }
    this.settings = snapshot;
    this.notify();
    return ok(cloneSettings(this.settings));
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener(cloneSettings(this.settings));
      } catch (error) {
        this.logger?.error("SettingsStore", "设置监听器执行失败", error);
      }
    }
  }
}
