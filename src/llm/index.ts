/**
 * LLM 与流式传输引擎对外入口
 */

export { LlmClient, resolveTaskConfig } from "./client";
export type { JsonRequester, LlmClientOptions } from "./client";

export {
  DEFAULT_RETRY_BASE_DELAY_MS,
  EMBEDDING_MAX_RETRIES,
  EMBEDDING_RETRY_BASE_DELAY_MS,
  OVERLOAD_BASE_DELAY_MS,
  ProviderAbortError,
  ProviderNetworkError,
  ProviderTimeoutError,
  UNCERTAIN_KIND,
  UPSTREAM_OVERLOADED_KIND,
  calculateRetryDelayMs,
  isEmbeddingRetryable503,
  isRetryableError,
  mapHttpError,
  mapStreamError,
  normalizeExternalHttpUrl,
  safeStreamNetworkCode,
  sanitizeProviderErrorDetail,
  sanitizeStreamErrorResult,
  sanitizeUrl,
  summarizeProviderErrorDetails,
} from "./errors";

export {
  ANTHROPIC_API_VERSION,
  buildAuthHeaders,
  buildChatRequestPlan,
  buildEmbedRequestPlan,
  buildGeminiStreamUrl,
  buildJsonSchemaResponseFormat,
  buildProviderApiUrl,
  buildWebSearchPolicy,
  extractTokenUsage,
  geminiServiceTier,
  isChatProtocol,
  openAIServiceTier,
  parseAnthropicMessagesResponse,
  parseChatResponse,
  parseGeminiGenerateResponse,
  parseOpenAIChatResponse,
  parseOpenAIEmbedResponse,
  parseOpenAIResponsesResponse,
  resolveWebSearchOptions,
  suppressChatSampling,
  unsupportedOpenAIReasoningEffort,
  validateChatParameters,
} from "./protocols";
export type { ChatProtocol, ProtocolAuthScheme, RequestPlan } from "./protocols";

export {
  MAX_PROVIDER_STREAM_BYTES,
  aggregateProviderStream,
  createProgressTracker,
  createRendererStreamRequester,
  createStreamCompletionTracker,
  hasProviderStreamFraming,
  parseSseEvents,
  requestNodeStream,
  safeStreamResponseEvidence,
} from "./stream";
export type {
  StreamDiagnostics,
  StreamEvent,
  StreamProtocol,
  StreamRequest,
  StreamRequester,
  StreamResponse,
  StreamTransport,
} from "./stream";
