import { err, ok } from "../types";
import type { ChatResponse, EmbedBatchResponse, EmbedResponse, Result, UrlCitation } from "../types";
import { readResponsesReplayOutput, replayVisibleText } from "../utils/responses-replay";
import { normalizeExternalHttpUrl } from "./url-utils";
import { readProviderTokenUsage, tokenUsageCounts, withProviderTokenUsage } from "./provider-token-usage";

interface OpenAIChatResponse {
  choices: Array<{
    message: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  };
}

interface OpenAIEmbedResponse {
  data: Array<{ index?: number; embedding: number[] }>;
  usage?: { prompt_tokens: number; total_tokens: number };
}

interface OpenAIResponsesAnnotation {
  type?: string;
  url?: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

interface OpenAIResponsesContentPart {
  type?: string;
  text?: unknown;
  value?: unknown;
  annotations?: OpenAIResponsesAnnotation[];
}

interface OpenAIResponsesOutputItem {
  type?: string;
  phase?: string;
  content?: OpenAIResponsesContentPart[] | string;
  text?: unknown;
  output_text?: unknown;
}

interface OpenAIResponsesResponse {
  id?: string;
  status?: string;
  error?: { code?: string; message?: string } | null;
  output_text?: unknown;
  output?: OpenAIResponsesOutputItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  };
  incomplete_details?: { reason?: string } | null;
}

interface GeminiCandidate {
  content?: { parts?: Array<{ text?: string }> };
  finishReason?: string;
  groundingMetadata?: {
    groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    groundingSupports?: Array<{
      segment?: { partIndex?: number; startIndex?: number; endIndex?: number; text?: string };
      groundingChunkIndices?: number[];
    }>;
  };
}

interface GeminiGenerateResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  promptFeedback?: { blockReason?: string };
}

const EMPTY_CONTENT_FINISH_REASONS: ReadonlySet<string> = new Set([
  "length", "recitation", "content_filter", "refusal", "safety", "blocked",
]);
const OPENAI_CHAT_FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop", "length", "content_filter", "refusal", "safety", "blocked",
]);
const GEMINI_FINISH_REASONS: ReadonlySet<string | undefined> = new Set([
  undefined, "stop", "length", "safety", "recitation", "blocked",
]);

/** Small non-sensitive whitelist; never copy arbitrary response metadata. */
function reportedMetadata(raw: unknown): Pick<ChatResponse, "reportedModel" | "reportedCacheMode" | "reportedCacheTtl" | "reportedServiceTier"> {
  const root = asRecord(raw);
  const model = root?.model ?? root?.modelVersion;
  const options = asRecord(root?.prompt_cache_options);
  const usageMetadata = asRecord(root?.usageMetadata);
  const serviceTier = usageMetadata?.serviceTier ?? root?.serviceTier ?? root?.service_tier;
  return {
    ...(typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/.test(model) ? { reportedModel: model } : {}),
    ...(options?.mode === "implicit" || options?.mode === "explicit" ? { reportedCacheMode: options.mode } : {}),
    ...(options?.ttl === "30m" ? { reportedCacheTtl: options.ttl } : {}),
    ...(typeof serviceTier === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(serviceTier) ? { reportedServiceTier: serviceTier } : {}),
  };
}

export function mayHaveEmptyContent(reason: string | undefined): boolean {
  return reason !== undefined && EMPTY_CONTENT_FINISH_REASONS.has(reason);
}

export function validateChatFinishReason(
  finishReason: string | undefined,
  details?: Record<string, unknown>,
): Result<void> {
  if (finishReason === "length") {
    return err("E214_MODEL_OUTPUT_TRUNCATED", "模型输出因长度限制被截断", {
      ...details,
      finishReason,
    });
  }
  if (finishReason === "content_filter" || finishReason === "refusal" ||
    finishReason === "safety" || finishReason === "blocked" || finishReason === "recitation") {
    return err("E213_SAFETY_VIOLATION", "模型因安全策略拒绝或截断了输出", {
      ...details,
      finishReason,
    });
  }
  return ok(undefined);
}


export function parseOpenAIChatResponse(raw: unknown): Result<ChatResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Chat Completions 返回非对象响应");
  }
  const data = raw as OpenAIChatResponse;
  if (!Array.isArray(data.choices) || data.choices.length === 0) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "API 返回缺少 choices");
  }

  const firstChoice = data.choices[0];
  const content = firstChoice?.message?.content;
  const finishReason = firstChoice?.finish_reason ?? undefined;
  if (!OPENAI_CHAT_FINISH_REASONS.has(finishReason ?? "")) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Chat Completions 返回未支持的停止原因: ${finishReason ?? "missing"}`);
  }
  if (!mayHaveEmptyContent(finishReason) && typeof content !== "string") {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "API 返回格式异常：缺少 message.content");
  }

  return ok(withProviderTokenUsage({
    ...reportedMetadata(raw),
    content: typeof content === "string" ? content : "",
    finishReason,
  }, "openai-chat-completions", raw));
}

export function parseGeminiGenerateResponse(raw: unknown): Result<ChatResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini generateContent 返回非对象响应");
  }
  const data = raw as GeminiGenerateResponse;
  const firstCandidate = data.candidates?.[0];
  const rawFinishReason = firstCandidate?.finishReason ?? data.promptFeedback?.blockReason;
  if (rawFinishReason !== undefined && typeof rawFinishReason !== "string") {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini finishReason 结构不受支持");
  }
  const finishReason = normalizeGeminiFinishReason(rawFinishReason);
  const parts = firstCandidate?.content?.parts;
  if (parts !== undefined && (!Array.isArray(parts) || parts.some((part) => !asRecord(part)))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini parts 结构不受支持");
  }
  const content = parts
    ?.filter((part) => typeof part.text === "string")
    .map((part) => part.text as string)
    .join("") ?? "";
  if (!GEMINI_FINISH_REASONS.has(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Gemini 返回未支持的停止原因: ${finishReason}`);
  }
  if (!content && !mayHaveEmptyContent(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini API 返回格式异常：缺少 candidates 内容");
  }
  // 在引用提取前验证容器和元素，避免正文有效时仍抛出 TypeError。
  const grounding = firstCandidate?.groundingMetadata;
  const chunks = grounding?.groundingChunks;
  const supports = grounding?.groundingSupports;
  if (chunks !== undefined && (!Array.isArray(chunks) || chunks.some((chunk) => !asRecord(chunk)))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini groundingChunks 结构不受支持");
  }
  if (supports !== undefined && (!Array.isArray(supports) || supports.some((support) =>
    !asRecord(support) || (support.groundingChunkIndices !== undefined && !Array.isArray(support.groundingChunkIndices))))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Gemini groundingSupports 结构不受支持");
  }

  return ok(withProviderTokenUsage({
    ...reportedMetadata(raw),
    content,
    citations: extractGeminiCitations(firstCandidate, content),
    webSearchUsed: firstCandidate?.groundingMetadata !== undefined,
    finishReason,
  }, "gemini-generative-language", raw));
}

export function parseOpenAIResponsesResponse(raw: unknown): Result<ChatResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses 返回非对象响应");
  }
  const data = raw as OpenAIResponsesResponse;
  if (data.output !== undefined && !Array.isArray(data.output)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses output 结构不受支持");
  }
  if (Array.isArray(data.output) && data.output.some((item) =>
    !item || typeof item !== "object" || Array.isArray(item))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses output 包含无法识别的项目");
  }
  // 中转接口允许字符串内容；其他非数组结构必须在文本提取前拒绝。
  if (data.output?.some((item) => (item.type === "message" || item.type === undefined)
    && item.content !== undefined && typeof item.content !== "string" && !Array.isArray(item.content))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses message content 结构不受支持");
  }
  // 引用与正文属于同一响应；畸形引用必须返回格式错误，避免落入请求异常处理。
  if (selectedResponsesMessages(data).some((item) => Array.isArray(item.content)
    && item.content.some((part) => asRecord(part) && part.annotations !== undefined
      && (!Array.isArray(part.annotations) || part.annotations.some((annotation) => !asRecord(annotation)))))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses annotations 结构不受支持");
  }
  const nativeContent = extractResponsesText(data);
  const fallback = !nativeContent && Array.isArray((raw as Record<string, unknown>).choices)
    ? parseOpenAIChatResponse(raw)
    : undefined;
  if (fallback && !fallback.ok) return fallback;
  const content = nativeContent || fallback?.value.content || "";
  const incompleteReason = data.incomplete_details?.reason;
  const finishReason = incompleteReason === "max_output_tokens" ? "length" : incompleteReason ?? fallback?.value.finishReason;
  const responseShape = describeResponsesShape(data);

  if (data.status && data.status !== "completed" && data.status !== "incomplete") {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Responses 返回未完成状态: ${data.status}`, { responseShape });
  }
  // The explicit incomplete state is authoritative even when its optional
  // details are absent. Only recognized failure reasons can pass to the
  // executor's existing length/safety checks; visible text is not completion.
  if (data.status === "incomplete" && !incompleteReason && !mayHaveEmptyContent(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses 返回未完成结果且缺少中断原因，未接受部分输出", { responseShape });
  }
  if (incompleteReason && !mayHaveEmptyContent(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Responses 返回未支持的中断原因: ${incompleteReason}`, {
      responseShape,
      incompleteReason,
    });
  }
  const responseError = asRecord(data.error);
  if (responseError) {
    const providerCode = typeof responseError.code === "string" ? responseError.code : "unknown";
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Responses 返回错误: ${providerCode}`, {
      responseShape,
      providerCode,
    });
  }
  if (data.output?.some((item) => item.type === "function_call" || item.type === "computer_call")) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Responses 返回了插件未处理的客户端工具调用", { responseShape });
  }
  if (!content && !mayHaveEmptyContent(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "API 返回格式异常：Responses 没有可见文本", { responseShape });
  }

  const replayOutput = data.status === "completed" ? readResponsesReplayOutput(data.output) : undefined;
  return ok(withProviderTokenUsage({
    ...reportedMetadata(raw),
    content,
    ...(replayOutput && replayVisibleText(replayOutput) === content ? { responsesOutput: replayOutput } : {}),
    ...(typeof data.id === "string" ? { responseId: data.id } : {}),
    citations: extractResponsesCitations(data, content),
    webSearchUsed: data.output?.some((item) => item.type === "web_search_call") ?? false,
    finishReason,
  }, "openai-responses", raw));
}

export function parseOpenAIEmbedResponse(raw: unknown): Result<EmbedResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 返回非对象响应");
  }
  const data = raw as OpenAIEmbedResponse;
  if (!Array.isArray(data.data) || data.data.length === 0) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 返回缺少 data");
  }
  const first = data.data[0];
  if (!first || !Array.isArray(first.embedding)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 返回格式异常：缺少 embedding");
  }
  if (first.embedding.length === 0 || !Array.from(first.embedding).every((value) =>
    typeof value === "number" && Number.isFinite(value))) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 返回格式异常：embedding 必须是非空有限数值数组");
  }
  const { tokensUsed } = tokenUsageCounts(readProviderTokenUsage("openai-embeddings", raw));
  return ok({ embedding: first.embedding, ...(tokensUsed !== undefined ? { tokensUsed } : {}) });
}

export function parseOpenAIEmbedBatchResponse(raw: unknown, expectedCount: number): Result<EmbedBatchResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 批量返回非对象响应");
  }
  const data = raw as OpenAIEmbedResponse;
  if (!Array.isArray(data.data) || data.data.length !== expectedCount) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 批量返回数量与请求不一致");
  }
  const ordered: Array<number[] | undefined> = new Array<number[] | undefined>(expectedCount);
  const hasCompleteIndices = data.data.every(
    (item) => item !== null && typeof item === "object" && typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0 && item.index < expectedCount,
  );
  for (let i = 0; i < data.data.length; i += 1) {
    const item = data.data[i];
    if (!item || !Array.isArray(item.embedding) || item.embedding.length === 0
      || !Array.from(item.embedding).every((value) => typeof value === "number" && Number.isFinite(value))) {
      return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 批量返回格式异常：embedding 必须是非空有限数值数组");
    }
    const targetIndex = hasCompleteIndices ? (item.index as number) : i;
    if (ordered[targetIndex] !== undefined) {
      return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 批量返回存在重复索引");
    }
    ordered[targetIndex] = item.embedding;
  }
  if (ordered.some((entry) => entry === undefined)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Embeddings 批量返回索引不完整");
  }
  const { tokensUsed } = tokenUsageCounts(readProviderTokenUsage("openai-embeddings", raw));
  return ok({
    embeddings: ordered as number[][],
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
  });
}

function normalizeGeminiFinishReason(reason?: string): string | undefined {
  switch (reason) {
    case undefined: return undefined;
    case "STOP": return "stop";
    case "MAX_TOKENS": return "length";
    case "SAFETY":
    case "IMAGE_SAFETY": return "safety";
    case "RECITATION": return "recitation";
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII": return "blocked";
    default: return reason.toLowerCase();
  }
}

/** 将 UTF-8 字节边界映射为 JS UTF-16 索引；非字符边界位置为 -1。 */
function buildUtf8ByteToUtf16Map(text: string): Int32Array {
  let totalBytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    totalBytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  const map = new Int32Array(totalBytes + 1).fill(-1);
  let byteOffset = 0;
  for (let i = 0; i < text.length; ) {
    map[byteOffset] = i;
    const cp = text.codePointAt(i)!;
    byteOffset += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  map[byteOffset] = text.length;
  return map;
}

function isMidSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function extractGeminiCitations(candidate: GeminiCandidate | undefined, content: string): UrlCitation[] {
  const citations: UrlCitation[] = [];
  const seenUrls = new Set<string>();
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  for (const chunk of chunks) {
    const url = normalizeExternalHttpUrl(chunk.web?.uri);
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    citations.push({ url, title: chunk.web?.title?.trim() || undefined });
  }
  const supports = candidate?.groundingMetadata?.groundingSupports ?? [];
  if (supports.length === 0) return citations;

  // Gemini groundingSupports.segment 的 startIndex/endIndex 按官方定义是 UTF-8 字节偏移，
  // 需按 part 或完整正文换算为 JS UTF-16 字符索引，否则会在多字节中文文本中漂移并劈断链接。
  const partRanges = new Map<number, { text: string; offset: number; byteMap?: Int32Array }>();
  let runningOffset = 0;
  const parts = candidate?.content?.parts ?? [];
  for (let i = 0; i < parts.length; i++) {
    const text = parts[i]?.text;
    if (typeof text === "string") {
      partRanges.set(i, { text, offset: runningOffset });
      runningOffset += text.length;
    }
  }
  let fullContentByteMap: Int32Array | undefined;

  for (const support of supports) {
    const segment = support.segment;
    if (!segment) continue;
    const rawStart = segment.startIndex === undefined ? 0 : segment.startIndex;
    const rawEnd = segment.endIndex;
    if (
      typeof rawStart !== "number"
      || typeof rawEnd !== "number"
      || !Number.isSafeInteger(rawStart)
      || !Number.isSafeInteger(rawEnd)
      || rawStart < 0
      || rawEnd <= rawStart
    ) {
      continue;
    }

    let targetText: string;
    let baseOffset: number;
    let byteMap: Int32Array;
    if (segment.partIndex !== undefined) {
      if (!Number.isSafeInteger(segment.partIndex)) continue;
      const partEntry = partRanges.get(segment.partIndex);
      if (!partEntry) continue;
      targetText = partEntry.text;
      baseOffset = partEntry.offset;
      partEntry.byteMap ??= buildUtf8ByteToUtf16Map(targetText);
      byteMap = partEntry.byteMap;
    } else {
      targetText = content;
      baseOffset = 0;
      fullContentByteMap ??= buildUtf8ByteToUtf16Map(content);
      byteMap = fullContentByteMap;
    }

    let localStart = rawEnd < byteMap.length ? byteMap[rawStart] : -1;
    let localEnd = rawEnd < byteMap.length ? byteMap[rawEnd] : -1;
    const hasValidUtf8Range = localStart >= 0 && localEnd > localStart;
    const expectedText = typeof segment.text === "string" && segment.text.length > 0 ? segment.text : undefined;

    if (expectedText !== undefined) {
      if (!hasValidUtf8Range || targetText.slice(localStart, localEnd) !== expectedText) {
        // 兼容已将偏移转为 UTF-16 字符索引的中转网关；若两者均与 segment.text 不符则丢弃漂移范围。
        if (
          rawEnd <= targetText.length
          && !isMidSurrogatePair(targetText, rawStart)
          && !isMidSurrogatePair(targetText, rawEnd)
          && targetText.slice(rawStart, rawEnd) === expectedText
        ) {
          localStart = rawStart;
          localEnd = rawEnd;
        } else {
          continue;
        }
      }
    } else if (!hasValidUtf8Range) {
      continue;
    }

    const startIndex = baseOffset + localStart;
    const endIndex = baseOffset + localEnd;
    if (!isValidCitationRange(startIndex, endIndex, content)) continue;
    for (const chunkIndex of support.groundingChunkIndices ?? []) {
      const chunk = chunks[chunkIndex];
      const url = normalizeExternalHttpUrl(chunk?.web?.uri);
      if (!url) continue;
      citations.push({ url, title: chunk.web?.title?.trim() || undefined, startIndex, endIndex });
    }
  }
  return citations;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Relay implementations sometimes wrap output text in `{value}` or use the
 * raw Responses `type: "text"` part instead of the SDK convenience field.
 * Only visible text-bearing fields are accepted; reasoning summaries are not
 * promoted to task output.
 */
function textValue(value: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => textValue(item, depth + 1)).join("");
  const record = asRecord(value);
  if (!record) return "";
  if (record.value !== undefined) return textValue(record.value, depth + 1);
  if (record.text !== undefined) return textValue(record.text, depth + 1);
  return "";
}

function isVisibleResponsesPart(type: unknown): boolean {
  return type === "output_text" || type === "text" || type === undefined;
}

/** Explicit final phases are authoritative; old relays without phase metadata
 * retain their SDK-text fallback. Commentary is never task output when the
 * response distinguishes it from a final answer. */
function selectedResponsesMessages(data: OpenAIResponsesResponse): OpenAIResponsesOutputItem[] {
  const messages = (data.output ?? []).filter(item => item.type === "message" || item.type === undefined);
  const finals = messages.filter(item => item.phase === "final_answer");
  return finals.length > 0 ? finals : messages.filter(item => item.phase !== "commentary");
}

function extractResponsesText(data: OpenAIResponsesResponse): string {
  return extractResponsesTextWithPartOffsets(data).content;
}

function extractResponsesTextWithPartOffsets(data: OpenAIResponsesResponse): {
  content: string;
  offsets: WeakMap<object, number>;
} {
  const candidateOffsets = new WeakMap<object, number>();
  const direct = textValue(data.output_text);
  const chunks: string[] = [];
  let offset = 0;
  for (const item of selectedResponsesMessages(data)) {
    if (item.type === "message") {
      const itemText = textValue(item.text ?? item.output_text);
      if (itemText) { chunks.push(itemText); offset += itemText.length; }
    }
    if (typeof item.content === "string") {
      chunks.push(item.content);
      offset += item.content.length;
      continue;
    }
    for (const part of item.content ?? []) {
      if (!part || typeof part !== "object" || Array.isArray(part) || !isVisibleResponsesPart(part.type)) continue;
      const partText = textValue(part.text ?? part.value);
      if (!partText) continue;
      candidateOffsets.set(part, offset);
      chunks.push(partText);
      offset += partText.length;
    }
  }
  const rebuilt = chunks.join("");
  const phased = data.output?.some(item => item.phase === "final_answer" || item.phase === "commentary");
  if (direct.length > 0 && !phased) {
    // Attach offsets only when the convenience field is the same selected text.
    return rebuilt === direct
      ? { content: direct, offsets: candidateOffsets }
      : { content: direct, offsets: new WeakMap<object, number>() };
  }
  return { content: rebuilt, offsets: candidateOffsets };
}

function describeResponsesShape(data: OpenAIResponsesResponse): Record<string, unknown> {
  const outputItems = data.output ?? [];
  const outputTypes = [...new Set(outputItems.map((item) =>
    typeof item.type === "string" ? item.type : "unknown",
  ))].slice(0, 12);
  const contentTypes = [...new Set(outputItems.flatMap((item) => {
    if (!Array.isArray(item.content)) return [];
    return item.content
      .filter((part) => part && typeof part === "object" && !Array.isArray(part))
      .map((part) => typeof part.type === "string" ? part.type : "unknown");
  }))].slice(0, 12);
  return {
    status: data.status,
    incompleteReason: data.incomplete_details?.reason,
    hasOutputText: textValue(data.output_text).length > 0,
    outputItemCount: outputItems.length,
    outputTypes,
    contentTypes,
    hasChoicesFallback: Array.isArray((data as unknown as Record<string, unknown>).choices),
  };
}

function extractResponsesCitations(data: OpenAIResponsesResponse, content: string): UrlCitation[] {
  const extracted = extractResponsesTextWithPartOffsets(data);
  const citations: UrlCitation[] = [];
  for (const item of selectedResponsesMessages(data)) {
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      if (!Array.isArray(part.annotations)) continue;
      for (const annotation of part.annotations) {
        if (annotation.type !== "url_citation") continue;
        const url = normalizeExternalHttpUrl(annotation.url);
        if (!url) continue;
        const offset = extracted.content === content ? extracted.offsets.get(part) : undefined;
        const startIndex = offset !== undefined && typeof annotation.start_index === "number" ? annotation.start_index + offset : undefined;
        const endIndex = offset !== undefined && typeof annotation.end_index === "number" ? annotation.end_index + offset : undefined;
        citations.push({
          url,
          title: annotation.title,
          ...(isValidCitationRange(startIndex, endIndex, content)
            ? { startIndex, endIndex }
            : {}),
        });
      }
    }
  }
  return citations;
}

function isValidCitationRange(
  startIndex: unknown,
  endIndex: unknown,
  content: string,
): boolean {
  return Number.isSafeInteger(startIndex) && Number.isSafeInteger(endIndex)
    && (startIndex as number) >= 0
    && (endIndex as number) > (startIndex as number)
    && (endIndex as number) <= content.length;
}

interface AnthropicCitation {
  type?: string;
  url?: string;
  title?: string;
}

interface AnthropicContentBlock {
  type?: string;
  text?: unknown;
  name?: string;
  citations?: AnthropicCitation[];
}

interface AnthropicMessagesResponse {
  id?: string;
  type?: string;
  role?: string;
  model?: string;
  content?: AnthropicContentBlock[];
  stop_reason?: string | null;
  error?: { type?: string; message?: string };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    server_tool_use?: { web_search_requests?: number };
  };
}

const ANTHROPIC_FINISH_REASONS: ReadonlySet<string | undefined> = new Set([
  undefined, "stop", "length", "refusal",
]);

function normalizeAnthropicStopReason(reason?: string | null): string | undefined {
  switch (reason) {
    case undefined:
    case null:
      return undefined;
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "refusal";
    default:
      return reason.toLowerCase();
  }
}

export function parseAnthropicMessagesResponse(raw: unknown): Result<ChatResponse> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Anthropic Messages 返回非对象响应");
  }
  const data = raw as AnthropicMessagesResponse;
  if (data.type === "error" || asRecord(data.error)) {
    const providerCode = typeof data.error?.type === "string" ? data.error.type : "unknown";
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Anthropic Messages 返回错误: ${providerCode}`, { providerCode });
  }
  if (!Array.isArray(data.content)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Anthropic Messages 返回格式异常：缺少 content 数组");
  }
  if (data.content.some((block) => asRecord(block)?.type === "tool_use")) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "Anthropic Messages 返回了插件未处理的客户端工具调用");
  }

  const finishReason = normalizeAnthropicStopReason(data.stop_reason);
  if (!ANTHROPIC_FINISH_REASONS.has(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", `Anthropic Messages 返回了插件未处理的停止原因: ${data.stop_reason}`, {
      stopReason: data.stop_reason,
    });
  }

  const chunks: string[] = [];
  const citations: UrlCitation[] = [];
  let offset = 0;
  let webSearchUsed = false;
  for (const block of data.content) {
    const record = asRecord(block);
    if (!record) continue;
    if (record.type === "web_search_tool_result" || (record.type === "server_tool_use" && record.name === "web_search")) {
      webSearchUsed = true;
      continue;
    }
    if (record.type !== "text" || typeof record.text !== "string") continue;
    const blockStart = offset;
    const blockText = record.text;
    chunks.push(blockText);
    offset += blockText.length;
    if (Array.isArray(record.citations)) {
      for (const rawCitation of record.citations) {
        const citation = asRecord(rawCitation);
        if (!citation || citation.type !== "web_search_result_location") continue;
        const url = normalizeExternalHttpUrl(typeof citation.url === "string" ? citation.url : undefined);
        if (!url) continue;
        webSearchUsed = true;
        const title = typeof citation.title === "string" && citation.title.trim() ? citation.title.trim() : undefined;
        citations.push({
          url,
          ...(title ? { title } : {}),
          ...(blockText.length > 0 ? { startIndex: blockStart, endIndex: offset } : {}),
        });
      }
    }
  }

  const serverToolUse = asRecord(data.usage?.server_tool_use);
  if (typeof serverToolUse?.web_search_requests === "number" && serverToolUse.web_search_requests > 0) {
    webSearchUsed = true;
  }

  const content = chunks.join("");
  const validFinish = validateChatFinishReason(finishReason);
  if (!validFinish.ok) return validFinish as Result<ChatResponse>;
  if (!content && !mayHaveEmptyContent(finishReason)) {
    return err("E207_PROVIDER_RESPONSE_UNSUPPORTED", "API 返回格式异常：Anthropic Messages 没有可见文本");
  }

  return ok(withProviderTokenUsage({
    ...reportedMetadata(raw),
    content,
    ...(typeof data.id === "string" ? { responseId: data.id } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    webSearchUsed,
    finishReason,
  }, "anthropic-messages", raw));
}
