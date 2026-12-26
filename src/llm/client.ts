/**
 * LLM 统一客户端：任务模型解析、流式/非流式调度、重试退避、嵌入串行队列与连接探测
 */

import { requestUrl, type RequestUrlParam } from "obsidian";
import { DEFAULT_ENDPOINTS, DEFAULT_MODEL_CAPABILITIES } from "../shared/types";
import type {
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  EmbedResponse,
  ILlmClient,
  ILogger,
  ModelCapabilities,
  ModelParameters,
  PluginSettings,
  ProviderConfig,
  ProviderProbeResult,
  ResolvedTaskConfig,
  Result,
  TaskType,
} from "../shared/types";
import { err, ok } from "../shared/utils";
import {
  EMBEDDING_MAX_RETRIES,
  EMBEDDING_RETRY_BASE_DELAY_MS,
  ProviderAbortError,
  ProviderNetworkError,
  ProviderTimeoutError,
  UNCERTAIN_KIND,
  calculateRetryDelayMs,
  isEmbeddingRetryable503,
  isRetryableError,
  mapHttpError,
  sanitizeProviderErrorDetail,
  sanitizeStreamErrorResult,
  sanitizeUrl,
  summarizeProviderErrorDetails,
  withProviderAttempts,
} from "./errors";
import {
  buildChatRequestPlan,
  buildEmbedRequestPlan,
  buildJsonSchemaResponseFormat,
  isChatProtocol,
  parseChatResponse,
  parseOpenAIEmbedResponse,
  suppressChatSampling,
  validateChatParameters,
} from "./protocols";
import {
  aggregateProviderStream,
  createRendererStreamRequester,
  hasProviderStreamFraming,
  requestNodeStream,
  safeStreamResponseEvidence,
  type StreamRequester,
  type StreamTransport,
} from "./stream";

const SILENT_LOGGER: ILogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const OFFICIAL_ORIGINS = new Set(
  Object.values(DEFAULT_ENDPOINTS).map((endpoint) => new URL(endpoint).origin),
);

function isOfficialBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl?.trim()) return true;
  try {
    return OFFICIAL_ORIGINS.has(new URL(baseUrl).origin);
  } catch {
    return false;
  }
}

function checkProviderAvailability(provider: ProviderConfig | undefined, providerId: string): Result<ProviderConfig> {
  if (!providerId.trim()) return err("E102_CONFIG_ERROR", "请先配置服务");
  if (!provider) return err("E201_PROVIDER_UNAVAILABLE", `服务不存在: ${providerId}`);
  if (!provider.enabled) return err("E201_PROVIDER_UNAVAILABLE", `服务已禁用: ${providerId}`);
  if (!provider.apiKey.trim() && isOfficialBaseUrl(provider.baseUrl)) {
    return err("E201_PROVIDER_UNAVAILABLE", `服务的 API Key 未配置: ${providerId}`);
  }
  return ok(provider);
}

/**
 * 解析任务的模型、协议、能力与三态参数（undefined 继承 / null 显式省略 / 具体值覆盖）。
 * 严禁按模型名称猜测协议；显式选择的服务不可用时直接报错，不静默回退到其他服务。
 */
export function resolveTaskConfig(settings: PluginSettings, taskType: TaskType): Result<ResolvedTaskConfig> {
  const task = settings.taskModels[taskType];
  const providerId = (task?.providerId || settings.defaultProviderId || "").trim();
  const availability = checkProviderAvailability(settings.providers[providerId], providerId);
  if (!availability.ok) return availability;
  const provider = availability.value;

  if (taskType === "index") {
    if (provider.embeddingApiFormat !== "openai-embeddings") {
      return err("E102_CONFIG_ERROR", `服务 ${providerId} 未启用受支持的嵌入协议 (openai-embeddings)`);
    }
  } else if (!isChatProtocol(provider.apiFormat)) {
    return err("E102_CONFIG_ERROR", `服务 ${providerId} 未启用受支持的聊天协议`);
  }

  const model = (task?.model?.trim() || (taskType === "index" ? provider.defaultEmbedModel : provider.defaultChatModel)?.trim() || "");
  if (!model) {
    return err("E102_CONFIG_ERROR", taskType === "index" ? `服务 ${providerId} 未配置嵌入模型` : `服务 ${providerId} 未配置聊天模型`);
  }

  const capabilities: ModelCapabilities = {
    ...DEFAULT_MODEL_CAPABILITIES,
    ...provider.capabilities,
    ...task?.capabilities,
  };
  // 按协议门控能力声明：仅保留协议真实支持的能力。
  if (provider.apiFormat !== "openai-responses") {
    if (provider.apiFormat !== "anthropic-messages") capabilities.promptCaching = false;
    capabilities.responseContinuation = false;
  }
  if (provider.apiFormat === "openai-chat-completions") {
    capabilities.nativeWebSearch = false;
  }

  // 三态参数合并：undefined 继承，null 显式省略，具体值覆盖。
  const parameters: ModelParameters = { ...(provider.parameters ?? {}) };
  for (const [key, value] of Object.entries(task?.parameters ?? {})) {
    if (value === null) delete parameters[key as keyof ModelParameters];
    else if (value !== undefined) Object.assign(parameters, { [key]: value });
  }

  const isGemini = provider.apiFormat === "gemini-generative-language";
  const reasoningEffort = capabilities.reasoning && !isGemini ? parameters.reasoning_effort : undefined;
  const thinkingLevel = capabilities.reasoning || isGemini ? parameters.thinkingLevel : undefined;
  const thinkingBudget = capabilities.reasoning && (isGemini || provider.apiFormat === "anthropic-messages")
    ? parameters.thinkingBudget
    : undefined;
  const samplingSuppressed = taskType !== "index"
    && suppressChatSampling(provider.apiFormat, model, reasoningEffort, thinkingBudget);

  return ok({
    providerId,
    model,
    provider: structuredClone(provider),
    capabilities,
    ...(capabilities.temperature && !samplingSuppressed && parameters.temperature !== undefined ? { temperature: parameters.temperature } : {}),
    ...(capabilities.topP && !samplingSuppressed && parameters.topP !== undefined ? { topP: parameters.topP } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
    ...(taskType !== "index" && parameters.serviceTier !== undefined ? { serviceTier: parameters.serviceTier } : {}),
    ...(parameters.maxTokens !== undefined ? { maxTokens: parameters.maxTokens } : {}),
    ...(taskType === "index" && parameters.embeddingDimension !== undefined ? { embeddingDimension: parameters.embeddingDimension } : {}),
  });
}

export type JsonRequester = (params: RequestUrlParam) => Promise<{
  status: number;
  headers?: Record<string, string>;
  text: string;
  json: unknown;
}>;

export interface LlmClientOptions {
  getSettings: () => PluginSettings;
  logger?: ILogger;
  streamRequester?: StreamRequester;
  rendererRequester?: StreamRequester;
  requestJson?: JsonRequester;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  now?: () => number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function withoutResponseBody(details: unknown): Record<string, unknown> {
  const rec = details && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : {};
  const out: Record<string, unknown> = {};
  if (rec.status !== undefined) out.status = rec.status;
  if (rec.kind !== undefined) out.kind = rec.kind;
  if (rec.retryAfterMs !== undefined) out.retryAfterMs = rec.retryAfterMs;
  return out;
}

/**
 * 当调用方传入包含 `<system_instructions>` 的整段提示词时，自动提取为 system 消息，
 * 并剥离后续多轮 user 消息中重复出现的 `<system_instructions>`，确保系统提示词与缓存前缀干净一致。
 */
function normalizePromptMessages(messages: ChatRequest["messages"]): ChatRequest["messages"] {
  if (messages.length === 0) return messages;
  let extractedSystem: string | null = null;
  const hasExplicitSystem = messages.some((m) => m.role === "system");
  const normalized: ChatRequest["messages"] = [];
  for (const msg of messages) {
    if (msg.role === "user" && msg.content.includes("<system_instructions>")) {
      const match = msg.content.match(/<system_instructions>([\s\S]*?)<\/system_instructions>/);
      if (match) {
        if (!hasExplicitSystem && extractedSystem === null && match[1].trim()) {
          extractedSystem = match[1].trim();
        }
        const stripped = msg.content.replace(/<system_instructions>[\s\S]*?<\/system_instructions>/, "").trim();
        if (stripped) normalized.push({ role: "user", content: stripped });
        continue;
      }
    }
    normalized.push(msg);
  }
  return extractedSystem ? [{ role: "system", content: extractedSystem }, ...normalized] : normalized;
}

export class LlmClient implements ILlmClient {
  private readonly getSettings: () => PluginSettings;
  private readonly logger: ILogger;
  private readonly streamRequester: StreamRequester;
  private readonly rendererRequester: StreamRequester;
  private readonly requestJsonFn: JsonRequester;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;
  private readonly activeControllers = new Set<AbortController>();
  private embedQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: LlmClientOptions) {
    this.getSettings = options.getSettings;
    this.logger = options.logger ?? SILENT_LOGGER;
    this.streamRequester = options.streamRequester ?? requestNodeStream;
    this.rendererRequester = options.rendererRequester ?? createRendererStreamRequester((...args) => window.fetch(...args));
    this.requestJsonFn = options.requestJson ?? ((params) => requestUrl(params));
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  resolveTaskConfig(settings: PluginSettings, taskType: TaskType): Result<ResolvedTaskConfig> {
    return resolveTaskConfig(settings, taskType);
  }

  async chat(request: ChatRequest): Promise<Result<ChatResponse>> {
    if (this.disposed) return err("E310_INVALID_STATE", "LLM 客户端已释放");
    const settings = this.getSettings();
    const providerResult = request.providerSnapshot
      ? checkProviderAvailability(request.providerSnapshot, request.providerId)
      : checkProviderAvailability(settings.providers[request.providerId], request.providerId);
    if (!providerResult.ok) return providerResult;
    const provider = providerResult.value;
    if (!isChatProtocol(provider.apiFormat)) {
      return err("E102_CONFIG_ERROR", `服务 ${request.providerId} 未启用受支持的聊天协议`);
    }
    const validation = validateChatParameters(request, provider.apiFormat);
    if (!validation.ok) return validation;

    const streaming = settings.enableStreamingKeepalive === true;
    const streamTransport: StreamTransport = settings.streamingTransport === "renderer-fetch" ? "renderer-fetch" : "node-http";
    const normalizedRequest: ChatRequest = { ...request, messages: normalizePromptMessages(request.messages) };
    const plan = buildChatRequestPlan(provider.apiFormat, normalizedRequest, provider, streaming);
    if ((provider.apiFormat === "gemini-generative-language" || provider.apiFormat === "anthropic-messages") && plan.contentCount === 0) {
      return err("E101_INVALID_INPUT", `${provider.apiFormat} 至少需要一条非 system 消息`);
    }

    const maxAttempts = streaming && streamTransport === "renderer-fetch"
      ? 1
      : Math.max(1, settings.providerMaxAttempts || 1);
    const totalTimeoutMs = Math.max(1, settings.providerTimeoutMs || 600_000);
    const deadline = this.now() + totalTimeoutMs;

    this.logger.debug("LlmClient", "发送聊天请求", {
      protocol: provider.apiFormat,
      providerId: request.providerId,
      model: request.model,
      streaming,
      streamTransport,
      url: sanitizeUrl(plan.url),
    });

    const result = await this.executeWithRetry(
      (remainingMs) => streaming
        ? this.dispatchStreamChat(provider.apiFormat as Exclude<ProviderConfig["apiFormat"], "disabled">, plan, provider.apiKey, streamTransport, remainingMs, request.signal, request.onProgress)
        : this.dispatchJsonRequest(plan, provider.apiKey, remainingMs, request.signal, (raw) => parseChatResponse(provider.apiFormat as Exclude<ProviderConfig["apiFormat"], "disabled">, raw)),
      { maxAttempts, deadline, signal: request.signal, label: request.requestLabel ?? provider.apiFormat },
    );

    if (!result.ok) {
      this.logger.error("LlmClient", "聊天请求失败", undefined, {
        providerId: request.providerId,
        model: request.model,
        code: result.error.code,
        details: summarizeProviderErrorDetails(result.error.details),
      });
    }
    return result;
  }

  /** 所有 embed() 调用经内部 promise 队列严格串行化，防止多篇笔记完成时互相碰撞。 */
  embed(request: EmbedRequest): Promise<Result<EmbedResponse>> {
    const run = (): Promise<Result<EmbedResponse>> => this.runEmbed(request);
    const resultPromise = this.embedQueue.then(run, run);
    this.embedQueue = resultPromise.then(() => undefined, () => undefined);
    return resultPromise;
  }

  private async runEmbed(request: EmbedRequest): Promise<Result<EmbedResponse>> {
    if (this.disposed) return err("E310_INVALID_STATE", "LLM 客户端已释放");
    const settings = this.getSettings();
    const providerResult = request.providerSnapshot
      ? checkProviderAvailability(request.providerSnapshot, request.providerId)
      : checkProviderAvailability(settings.providers[request.providerId], request.providerId);
    if (!providerResult.ok) return providerResult;
    const provider = providerResult.value;
    if (provider.embeddingApiFormat !== "openai-embeddings") {
      return err("E102_CONFIG_ERROR", `服务 ${request.providerId} 未启用受支持的嵌入协议 (openai-embeddings)`);
    }

    const plan = buildEmbedRequestPlan(request, provider);
    const deadline = this.now() + Math.max(1, settings.providerTimeoutMs || 600_000);
    const maxAttempts = EMBEDDING_MAX_RETRIES + 1;

    return this.executeWithRetry(
      async (remainingMs) => {
        const res = await this.dispatchJsonRequest(plan, provider.apiKey, remainingMs, request.signal, parseOpenAIEmbedResponse);
        if (!res.ok && isEmbeddingRetryable503(res.error)) {
          return err("E204_PROVIDER_ERROR", "嵌入服务暂时不可用 (503)，请稍后重试", res.error.details);
        }
        return res;
      },
      {
        maxAttempts,
        deadline,
        baseDelayMs: EMBEDDING_RETRY_BASE_DELAY_MS,
        signal: request.signal,
        label: "embedding",
      },
    );
  }

  async probe(provider: ProviderConfig, modelOverride?: string): Promise<ProviderProbeResult> {
    if (this.disposed) {
      return {
        chat: false,
        chatError: { code: "E310_INVALID_STATE", message: "LLM 客户端已释放" },
        embedding: false,
        embeddingError: { code: "E310_INVALID_STATE", message: "LLM 客户端已释放" },
      };
    }

    const timeoutMs = Math.max(1, this.getSettings().providerTimeoutMs || 60_000);
    let chat = false;
    let chatError: ProviderProbeResult["chatError"];
    let embedding = false;
    let embeddingError: ProviderProbeResult["embeddingError"];
    let embeddingProbe: ProviderProbeResult["embeddingProbe"];

    if (isChatProtocol(provider.apiFormat)) {
      const chatModel = (modelOverride || provider.defaultChatModel || "").trim();
      const avail = checkProviderAvailability(provider, "probe");
      if (!avail.ok) {
        chatError = { code: avail.error.code, message: avail.error.message };
      } else if (!chatModel) {
        chatError = { code: "E102_CONFIG_ERROR", message: "服务未设置默认聊天模型" };
      } else {
        const probeReq: ChatRequest = {
          providerId: "probe",
          providerSnapshot: provider,
          model: chatModel,
          requestLabel: "provider-probe",
          messages: [
            { role: "system", content: "Return only the requested short JSON object." },
            { role: "user", content: 'Return {"ok":true}.' },
          ],
          response_format: buildJsonSchemaResponseFormat("probe", {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          }),
        };
        const plan = buildChatRequestPlan(provider.apiFormat, probeReq, provider, false);
        const res = await this.dispatchJsonRequest(plan, provider.apiKey, timeoutMs, undefined, (raw) => parseChatResponse(provider.apiFormat as Exclude<ProviderConfig["apiFormat"], "disabled">, raw));
        chat = res.ok;
        if (!res.ok) chatError = { code: res.error.code, message: res.error.message };
      }
    }

    if (provider.embeddingApiFormat === "openai-embeddings") {
      const embedModel = (provider.defaultEmbedModel || "").trim();
      const requestedDimensions = provider.parameters?.embeddingDimension;
      embeddingProbe = { model: embedModel, ...(requestedDimensions !== undefined ? { requestedDimensions } : {}) };
      const avail = checkProviderAvailability(provider, "probe");
      if (!avail.ok) {
        embeddingError = { code: avail.error.code, message: avail.error.message };
      } else if (!embedModel) {
        embeddingError = { code: "E102_CONFIG_ERROR", message: "服务未设置默认嵌入模型" };
      } else if (requestedDimensions !== undefined && (!Number.isSafeInteger(requestedDimensions) || requestedDimensions <= 0)) {
        embeddingError = { code: "E101_INVALID_INPUT", message: "嵌入测试维度必须是正整数" };
      } else {
        const plan = buildEmbedRequestPlan({
          providerId: "probe",
          providerSnapshot: provider,
          model: embedModel,
          input: "connection test",
          dimensions: requestedDimensions,
        }, provider);
        const res = await this.dispatchJsonRequest(plan, provider.apiKey, timeoutMs, undefined, parseOpenAIEmbedResponse);
        if (!res.ok) {
          embeddingError = { code: res.error.code, message: res.error.message };
        } else if (requestedDimensions !== undefined && res.value.embedding.length !== requestedDimensions) {
          embeddingError = {
            code: "E210_MODEL_OUTPUT_INVALID",
            message: `嵌入测试返回维度 ${res.value.embedding.length}，与请求维度 ${requestedDimensions} 不一致`,
          };
        } else {
          embedding = true;
          embeddingProbe.actualDimensions = res.value.embedding.length;
        }
      }
    }

    return {
      chat,
      ...(chatError ? { chatError } : {}),
      embedding,
      ...(embeddingError ? { embeddingError } : {}),
      ...(embeddingProbe ? { embeddingProbe } : {}),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort("LlmClient disposed");
    }
    this.activeControllers.clear();
  }

  private createTrackedController(signal?: AbortSignal): { controller: AbortController; detach: () => void } {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) controller.abort(signal.reason);
    }
    return {
      controller,
      detach: () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        this.activeControllers.delete(controller);
      },
    };
  }

  private async executeWithRetry<T>(
    attemptFn: (remainingMs: number) => Promise<Result<T>>,
    options: { maxAttempts: number; deadline: number; baseDelayMs?: number; signal?: AbortSignal; label: string },
  ): Promise<Result<T>> {
    let attempt = 1;
    while (true) {
      if (this.disposed) return err("E310_INVALID_STATE", "LLM 客户端已释放");
      if (options.signal?.aborted) return err("E207_PROVIDER_ABORTED", "请求已取消", options.signal.reason);
      const remainingMs = Math.max(1, options.deadline - this.now());
      const result = await attemptFn(remainingMs);
      if (result.ok) return result;
      if (!isRetryableError(result.error) || attempt >= options.maxAttempts) {
        return withProviderAttempts(result.error, attempt);
      }
      const waitMs = calculateRetryDelayMs(result.error, attempt, options.baseDelayMs);
      if (this.now() + waitMs >= options.deadline) {
        return withProviderAttempts(result.error, attempt);
      }
      this.logger.warn("LlmClient", `${options.label} 将于 ${waitMs}ms 后进行第 ${attempt + 1} 次尝试`, {
        code: result.error.code,
        waitMs,
      });
      if (this.disposed) return err("E310_INVALID_STATE", "LLM 客户端已释放");
      const { controller, detach } = this.createTrackedController(options.signal);
      try {
        const okWait = await this.sleep(waitMs, controller.signal);
        if (this.disposed) return err("E310_INVALID_STATE", "LLM 客户端已释放");
        if (!okWait) return err("E207_PROVIDER_ABORTED", "请求已取消", options.signal?.reason);
      } finally {
        detach();
      }
      if (this.now() >= options.deadline) return withProviderAttempts(result.error, attempt);
      attempt += 1;
    }
  }

  private async dispatchJsonRequest<T>(
    plan: { url: string; headers: Record<string, string>; body: Record<string, unknown> },
    apiKey: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    parse: (raw: unknown) => Result<T>,
  ): Promise<Result<T>> {
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "请求已取消", signal.reason);
    const { controller, detach } = this.createTrackedController(signal);
    let dispatched = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderTimeoutError(timeoutMs)), timeoutMs);
      });
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(new ProviderAbortError(controller.signal.reason));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) reject(new ProviderAbortError(controller.signal.reason));
      });
      dispatched = true;
      const response = await Promise.race([
        this.requestJsonFn({
          url: plan.url,
          method: "POST",
          headers: plan.headers,
          body: JSON.stringify(plan.body),
          throw: false,
        }),
        timeoutPromise,
        abortPromise,
      ]);

      if (response.status < 200 || response.status >= 300) {
        return mapHttpError(response.status, typeof response.text === "string" ? response.text : "", apiKey, response.headers, this.now());
      }
      let payload: unknown;
      try {
        payload = response.json as unknown;
      } catch (parseError) {
        return err("E210_MODEL_OUTPUT_INVALID", "API 返回了非 JSON 响应", {
          rawError: sanitizeProviderErrorDetail(parseError instanceof Error ? parseError.message : String(parseError), apiKey),
        });
      }
      return parse(payload);
    } catch (error) {
      if (error instanceof ProviderAbortError || signal?.aborted) {
        return dispatched
          ? err("E206_PROVIDER_REQUEST_UNCERTAIN", "请求已发出但结果未知；不会自动重试", { kind: UNCERTAIN_KIND })
          : err("E207_PROVIDER_ABORTED", "请求已取消", signal?.reason);
      }
      if (error instanceof ProviderTimeoutError) {
        return err("E206_PROVIDER_REQUEST_UNCERTAIN", "Provider 请求超时，结果未知；为避免重复计费未自动重试", {
          kind: UNCERTAIN_KIND,
          timeoutMs: error.timeoutMs,
        });
      }
      const rawError = error instanceof Error ? error.message : String(error);
      return err(
        dispatched ? "E206_PROVIDER_REQUEST_UNCERTAIN" : "E204_PROVIDER_ERROR",
        dispatched ? "网络连接中断，结果未知；为避免重复计费未自动重试" : "网络请求失败，请检查网络连接",
        { kind: dispatched ? UNCERTAIN_KIND : "network", rawError: sanitizeProviderErrorDetail(rawError, apiKey) },
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      detach();
    }
  }

  private async dispatchStreamChat(
    protocol: Exclude<ProviderConfig["apiFormat"], "disabled">,
    plan: { url: string; headers: Record<string, string>; body: Record<string, unknown> },
    apiKey: string,
    transport: StreamTransport,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onProgress: ((deltaText: string) => void) | undefined,
  ): Promise<Result<ChatResponse>> {
    if (signal?.aborted) return err("E207_PROVIDER_ABORTED", "请求已取消", signal.reason);
    const { controller, detach } = this.createTrackedController(signal);
    const requester = transport === "renderer-fetch" ? this.rendererRequester : this.streamRequester;
    try {
      const response = await requester({
        protocol,
        transport,
        url: plan.url,
        headers: plan.headers,
        body: JSON.stringify(plan.body),
        timeoutMs,
        signal: controller.signal,
        onProgress,
      });
      this.logger.debug("LlmClient", "流式响应证据（不含正文）", safeStreamResponseEvidence(response, transport));

      if (response.status < 200 || response.status >= 300) {
        const mapped = mapHttpError(response.status, response.body, apiKey, response.headers, this.now());
        return transport === "renderer-fetch"
          ? err(mapped.error.code, mapped.error.message, withoutResponseBody(mapped.error.details))
          : mapped;
      }

      if (!hasProviderStreamFraming(response.headers, response.body)) {
        try {
          return parseChatResponse(protocol, JSON.parse(response.body));
        } catch {
          return err("E210_MODEL_OUTPUT_INVALID", "Provider 未返回可解析的流式事件或完整响应");
        }
      }

      const aggregated = aggregateProviderStream(protocol, response.body);
      if (!aggregated.ok) {
        return sanitizeStreamErrorResult(aggregated, transport, apiKey);
      }
      return parseChatResponse(protocol, aggregated.value);
    } catch (error) {
      if (error instanceof ProviderAbortError || signal?.aborted) {
        return this.disposed
          ? err("E310_INVALID_STATE", "LLM 客户端已释放")
          : err("E206_PROVIDER_REQUEST_UNCERTAIN", "请求已发出但结果未知；不会自动重试", { kind: UNCERTAIN_KIND });
      }
      if (error instanceof ProviderTimeoutError) {
        return err("E206_PROVIDER_REQUEST_UNCERTAIN", "Provider 流式请求超时，结果未知；为避免重复计费未自动重试", {
          kind: UNCERTAIN_KIND,
          timeoutMs: error.timeoutMs,
          phase: error.phase,
          transport,
        });
      }
      if (error instanceof ProviderNetworkError) {
        return err("E206_PROVIDER_REQUEST_UNCERTAIN", "Provider 流式连接中断，结果未知；为避免重复计费未自动重试", {
          kind: UNCERTAIN_KIND,
          phase: error.phase,
          transport,
          networkCode: error.networkCode,
        });
      }
      const rawError = error instanceof Error ? error.message : String(error);
      return err("E206_PROVIDER_REQUEST_UNCERTAIN", "网络连接中断，结果未知；为避免重复计费未自动重试", {
        kind: UNCERTAIN_KIND,
        rawError: sanitizeProviderErrorDetail(rawError, apiKey),
      });
    } finally {
      detach();
    }
  }
}
