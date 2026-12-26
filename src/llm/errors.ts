/**
 * LLM 错误分类、脱敏与退避重试策略
 */

import { err, sanitizeSecret } from "../shared/utils";
import type { Err, ErrorCode, Result } from "../shared/types";

/** 上游明确报告限流或容量过载时的 details.kind 标记，触发 5s/10s 长退避。 */
export const UPSTREAM_OVERLOADED_KIND = "upstream-overloaded";
/** 请求结果未知（如普通 502/503/504/524、超时、断连），禁止自动重试。 */
export const UNCERTAIN_KIND = "uncertain";

export const OVERLOAD_BASE_DELAY_MS = 5_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const EMBEDDING_RETRY_BASE_DELAY_MS = 1_000;
export const EMBEDDING_MAX_RETRIES = 2;

const MAX_ERROR_DETAIL_LENGTH = 500;

export type StreamPhase = "before-response" | "after-response";

export class ProviderTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly phase: StreamPhase = "after-response",
    readonly timeoutKind: "idle" | "total" = "idle",
  ) {
    super(`Provider request timed out after ${timeoutMs}ms`);
    this.name = "ProviderTimeoutError";
  }
}

export class ProviderAbortError extends Error {
  constructor(readonly reason: unknown) {
    super("Provider request aborted");
    this.name = "ProviderAbortError";
  }
}

const SAFE_NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "ENETUNREACH", "EHOSTUNREACH", "EACCES", "EPERM", "EPROTO",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** 仅透传白名单内的系统网络错误码，避免泄露 URL、证书或堆栈文本。 */
export function safeStreamNetworkCode(cause: unknown): string {
  if (!cause || typeof cause !== "object") return "UNKNOWN";
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && SAFE_NETWORK_CODES.has(code) ? code : "UNKNOWN";
}

export class ProviderNetworkError extends Error {
  readonly networkCode: string;
  constructor(
    readonly phase: StreamPhase,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ProviderNetworkError";
    this.networkCode = safeStreamNetworkCode(cause);
  }
}

/** URL 脱敏：仅保留协议、主机和路径。 */
export function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[invalid-url]";
  }
}

/** 仅接受外部 HTTP(S) 链接，去除凭据与 utm_ 追踪参数并转义括号。 */
export function normalizeExternalHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > 2048) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.search = url.search.slice(1).split("&").filter((part) => {
      try {
        return !/^utm_/i.test(decodeURIComponent(part.split("=", 1)[0].replace(/\+/g, " ")));
      } catch {
        return true;
      }
    }).join("&");
    return url.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
  } catch {
    return undefined;
  }
}

/** 脱敏错误详情中的 API Key、常见凭据字段与 URL 查询参数，并限制长度。 */
export function sanitizeProviderErrorDetail(raw: string, apiKey?: string): string {
  let sanitized = apiKey ? raw.split(apiKey).join("[redacted-api-key]") : raw;
  sanitized = sanitizeSecret(sanitized, apiKey);
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  sanitized = sanitized.replace(
    /\b(api[_-]?key|x[_-]?api[_-]?key|x[_-]?goog[_-]?api[_-]?key|access[_-]?token|api[_-]?token|authorization|password|secret|token)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    "$1=[redacted]",
  );
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => sanitizeUrl(url));
  sanitized = sanitized.trim();
  if (sanitized.length <= MAX_ERROR_DETAIL_LENGTH) return sanitized;
  return `${sanitized.slice(0, MAX_ERROR_DETAIL_LENGTH - 3)}...`;
}

/** 仅提取有限的结构化诊断字段写入日志，绝不记录完整请求或响应正文。 */
export function summarizeProviderErrorDetails(details: unknown): Record<string, unknown> | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of [
    "status", "kind", "upstreamKind", "phase", "timeoutMs", "providerType",
    "providerCode", "providerParam", "providerMessage", "eventType",
    "incompleteReason", "networkCode", "providerAttempts", "retryAfterMs",
  ]) {
    const value = source[key];
    if (typeof value === "string" || typeof value === "number") summary[key] = value;
  }
  const shape = source.responseShape;
  if (shape && typeof shape === "object" && !Array.isArray(shape)) {
    const s = shape as Record<string, unknown>;
    summary.responseShape = {
      status: typeof s.status === "string" ? s.status : undefined,
      incompleteReason: typeof s.incompleteReason === "string" ? s.incompleteReason : undefined,
      hasOutputText: typeof s.hasOutputText === "boolean" ? s.hasOutputText : undefined,
      outputItemCount: typeof s.outputItemCount === "number" ? s.outputItemCount : undefined,
      outputTypes: Array.isArray(s.outputTypes) ? s.outputTypes.slice(0, 12) : undefined,
      contentTypes: Array.isArray(s.contentTypes) ? s.contentTypes.slice(0, 12) : undefined,
      hasChoicesFallback: typeof s.hasChoicesFallback === "boolean" ? s.hasChoicesFallback : undefined,
    };
  }
  return Object.keys(summary).length > 0 ? summary : undefined;
}

interface HttpErrorEnvelope {
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
    status?: string;
    param?: string;
  };
}

const ACCOUNT_LIMIT_PATTERN =
  /spend[_ -]?cap|quota|billing|budget|payment|past[_ -]due|insufficient[_ -](?:balance|funds|credits?)|额度|余额|欠费/i;
const INVALID_KEY_PATTERN =
  /unregistered callers|(?:invalid|incorrect|expired|revoked|missing)[_ -]api[_ -]?key|api[_ -]?key[^.]{0,40}\b(?:invalid|incorrect|expired|revoked|missing|leaked|not valid)\b/i;
const OVERLOAD_PATTERN =
  /high demand|overloaded|(?:at|over|out of|no|insufficient)[_ -]capacity/i;

function parseRetryAfterMs(headers: Record<string, string> | undefined, now: number): number | undefined {
  if (!headers) return undefined;
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1]?.trim();
  if (!value) return undefined;

  let delay: number;
  if (/^\d+$/.test(value)) {
    delay = Number(value) * 1000;
  } else {
    // Date.parse 会把负数和小数也解释成日期，只接受 HTTP 日期格式。
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== value) return undefined;
    delay = timestamp - now;
  }
  return Math.min(120_000, Math.max(1_000, delay));
}

/** 将 HTTP 非 2xx 响应映射为统一错误结果，严格区分 403 配额/权限 与 密钥错误、过载 503 与 普通 503。 */
export function mapHttpError(
  status: number,
  responseText: string,
  apiKey?: string,
  headers?: Record<string, string>,
  now = Date.now(),
): Err {
  let rawDetail = responseText;
  let providerType: string | undefined;
  let providerCode: string | undefined;
  let providerParam: string | undefined;
  let structuredError = "";
  try {
    const parsed = JSON.parse(responseText) as HttpErrorEnvelope;
    if (parsed?.error?.message) rawDetail = parsed.error.message;
    providerType = parsed?.error?.type;
    providerCode = parsed?.error?.code === undefined ? undefined : String(parsed.error.code);
    providerParam = parsed?.error?.param;
    structuredError = [parsed?.error?.status, providerType, providerCode, parsed?.error?.message]
      .filter(Boolean)
      .join(" ");
  } catch {
    // 非 JSON 响应保留原始文本但不填充 structuredError，避免把网关 HTML 误判为过载
  }
  rawDetail = sanitizeProviderErrorDetail(rawDetail, apiKey);

  // 403 多数为消费上限、额度或权限受限；只有正文明确指向密钥错误时才归为认证失败。
  const accountLimited = ACCOUNT_LIMIT_PATTERN.test(`${structuredError} ${rawDetail}`);
  if (status === 401 || (status === 403 && !accountLimited && INVALID_KEY_PATTERN.test(`${structuredError} ${rawDetail}`))) {
    return err("E203_AUTH_FAILED", "认证失败，请检查 API Key 是否正确", { status, rawResponse: rawDetail });
  }
  if (status === 403) {
    return err(
      "E209_PROVIDER_ACCESS_DENIED",
      accountLimited
        ? "账户额度或消费上限已用尽，或计费状态异常 (403)；未自动重试"
        : "服务拒绝访问 (403)，请检查该密钥的模型权限、项目状态和地区限制；未自动重试",
      { status, rawResponse: rawDetail, providerMessage: rawDetail },
    );
  }

  // 普通 503 可能已经计费，只有明确的容量过载允许退避重试。
  if (status === 429 || (status === 503 && OVERLOAD_PATTERN.test(structuredError))) {
    const retryAfterMs = parseRetryAfterMs(headers, now);
    const details = {
      status,
      kind: UPSTREAM_OVERLOADED_KIND,
      rawResponse: rawDetail,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
    return status === 429
      ? err("E202_RATE_LIMITED", "请求频率超限，请稍后重试", details)
      : err("E204_PROVIDER_ERROR", "上游当前过载 (503)，请求未被接收，请稍后重试", details);
  }

  if (status === 529) {
    return err("E204_PROVIDER_ERROR", "服务过载 (529)，请稍后重试", {
      status,
      kind: UPSTREAM_OVERLOADED_KIND,
      rawResponse: rawDetail,
      ...(providerType ? { providerType } : {}),
    });
  }

  if (status === 408) {
    return err(
      "E206_PROVIDER_REQUEST_UNCERTAIN",
      "服务请求超时，结果未知；为避免重复计费未自动重试",
      { status, kind: UNCERTAIN_KIND, upstreamKind: "upstream-http", rawResponse: rawDetail },
    );
  }

  if (status === 502 || status === 503 || status === 504 || status === 524) {
    return err(
      "E206_PROVIDER_REQUEST_UNCERTAIN",
      `服务或中转上游连接中断 (${status})，结果未知；为避免重复计费未自动重试`,
      { status, kind: UNCERTAIN_KIND, upstreamKind: "upstream-http", rawResponse: rawDetail },
    );
  }

  if (status >= 500) {
    return err("E204_PROVIDER_ERROR", `服务或中转上游错误 (${status})，请稍后重试`, {
      status,
      rawResponse: rawDetail,
    });
  }

  if (status >= 400 && status < 500) {
    const schemaUnsupported =
      /json[_ -]?schema|response[_ -]?schema|response[_ -]?format|text\.format|output_config/i.test(`${providerParam ?? ""} ${rawDetail}`)
      && /not supported|unsupported|does not support|not available|不支持/i.test(rawDetail);
    if (schemaUnsupported) {
      return err(
        "E101_INVALID_INPUT",
        "所选模型或接口不支持 JSON Schema，请更换支持该格式的模型或接口；未自动降级或重试",
        { status, rawResponse: rawDetail, providerMessage: rawDetail },
      );
    }
    return err("E101_INVALID_INPUT", `API 请求无效 (${status})，请检查协议、模型和参数`, {
      status,
      rawResponse: rawDetail,
      providerMessage: rawDetail,
      ...(providerType ? { providerType } : {}),
      ...(providerCode ? { providerCode } : {}),
      ...(providerParam ? { providerParam } : {}),
    });
  }

  return err("E204_PROVIDER_ERROR", `API 返回异常状态 (${status})`, { status, rawResponse: rawDetail });
}

/** 流内错误码映射：限流与服务端明确错误可重试，其余保留失败语义。 */
const STREAM_ERROR_CODES: ReadonlyMap<string | undefined, ErrorCode> = new Map([
  ["invalid_request", "E101_INVALID_INPUT"],
  ["invalid_request_error", "E101_INVALID_INPUT"],
  ["authentication_error", "E203_AUTH_FAILED"],
  ["permission_error", "E209_PROVIDER_ACCESS_DENIED"],
  ["rate_limit_error", "E202_RATE_LIMITED"],
  ["server_error", "E204_PROVIDER_ERROR"],
  ["service_unavailable", "E204_PROVIDER_ERROR"],
  ["internal_error", "E204_PROVIDER_ERROR"],
  ["overloaded_error", "E204_PROVIDER_ERROR"],
  ["api_error", "E204_PROVIDER_ERROR"],
  ["429", "E202_RATE_LIMITED"],
  ["RESOURCE_EXHAUSTED", "E202_RATE_LIMITED"],
  ["500", "E204_PROVIDER_ERROR"],
  ["INTERNAL", "E204_PROVIDER_ERROR"],
  ["503", "E204_PROVIDER_ERROR"],
  ["UNAVAILABLE", "E204_PROVIDER_ERROR"],
  ["529", "E204_PROVIDER_ERROR"],
]);

const STREAM_CAPACITY_CODES: ReadonlySet<string | undefined> = new Set([
  "429", "RESOURCE_EXHAUSTED", "503", "UNAVAILABLE", "529", "overloaded_error", "rate_limit_error",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function mapStreamError(protocol: string, eventType: string, data: Record<string, unknown>): Err {
  const response = asRecord(data.response);
  const errorObj = asRecord(data.error) ?? asRecord(response?.error);
  const rawCode = errorObj?.code ?? errorObj?.type ?? errorObj?.status ?? data.code;
  const normalizedCode = typeof rawCode === "string" || typeof rawCode === "number"
    ? String(rawCode).trim()
    : "";
  const providerCode = /^[A-Za-z0-9_.:-]{1,80}$/.test(normalizedCode) ? normalizedCode : undefined;
  const providerStatus = typeof errorObj?.status === "string" ? errorObj.status : undefined;
  const errorCode: ErrorCode = STREAM_ERROR_CODES.get(providerCode)
    ?? STREAM_ERROR_CODES.get(providerStatus)
    ?? "E208_PROVIDER_STREAM_FAILED";
  const capacityLimited = STREAM_CAPACITY_CODES.has(providerCode) || STREAM_CAPACITY_CODES.has(providerStatus);
  const providerText = errorObj?.message ?? data.message;
  const retryNote = errorCode === "E204_PROVIDER_ERROR" || errorCode === "E202_RATE_LIMITED" ? "" : "；未自动重试";
  const suffix = providerCode ? `，上游代码 ${providerCode}` : "";
  return err(
    errorCode,
    `${protocol} 流式请求明确失败（事件 ${eventType}${suffix}）${retryNote}`,
    {
      eventType,
      ...(providerCode ? { providerCode } : {}),
      ...(capacityLimited ? { kind: UPSTREAM_OVERLOADED_KIND } : {}),
      ...(typeof providerText === "string" ? { rawResponse: providerText } : {}),
    },
  );
}

/** 仅允许对明确可重试的限流与上游错误自动重试；结果未知错误严禁重试。 */
export function isRetryableError(error: Err["error"]): boolean {
  if (error.code === "E202_RATE_LIMITED") return true;
  if (error.code === "E204_PROVIDER_ERROR") return true;
  return false;
}

/** 嵌入请求遇到任何 503 都可安全重算。 */
export function isEmbeddingRetryable503(error: Err["error"]): boolean {
  if (error.code !== "E206_PROVIDER_REQUEST_UNCERTAIN") return false;
  const details = asRecord(error.details);
  return details?.status === 503;
}

/** 计算指数退避毫秒数；过载/限流从 5 秒起步翻倍（5s, 10s, ...）。 */
export function calculateRetryDelayMs(
  error: Err["error"],
  attempt: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
): number {
  const details = asRecord(error.details);
  const isOverloaded = error.code === "E202_RATE_LIMITED" || details?.kind === UPSTREAM_OVERLOADED_KIND;
  const base = isOverloaded ? Math.max(baseDelayMs, OVERLOAD_BASE_DELAY_MS) : baseDelayMs;
  const backoff = base * Math.pow(2, Math.max(0, attempt - 1));
  return typeof details?.retryAfterMs === "number" ? Math.max(backoff, details.retryAfterMs) : backoff;
}

export function withProviderAttempts(error: Err["error"], providerAttempts: number): Err {
  const existing = error.details;
  const details = existing !== null && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>), providerAttempts }
    : { ...(existing === undefined ? {} : { providerErrorDetails: existing }), providerAttempts };
  return err(error.code, error.message, details);
}

export function sanitizeStreamErrorResult(result: Result<never>, transport: "node-http" | "renderer-fetch", apiKey: string): Err {
  const error = result.ok ? err("E500_INTERNAL_ERROR", "Unexpected ok result").error : result.error;
  const details = asRecord(error.details);
  if (typeof details?.rawResponse !== "string") return err(error.code, error.message, error.details);
  const { rawResponse, ...rest } = details;
  return err(
    error.code,
    error.message,
    transport === "renderer-fetch"
      ? rest
      : { ...rest, rawResponse: sanitizeProviderErrorDetail(rawResponse, apiKey) },
  );
}
