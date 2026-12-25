/**
 * 流式传输（Node http/https 与 renderer fetch）与 SSE/NDJSON 解码聚合
 * 支持网关在 HTTP 200 流尾追加不带 data: 前缀的错误 JSON（单行或多行），并实时回调增量文本。
 */

import * as http from "node:http";
import * as https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { err, ok } from "../shared/utils";
import type { Result } from "../shared/types";
import {
  ProviderAbortError,
  ProviderNetworkError,
  ProviderTimeoutError,
  UNCERTAIN_KIND,
  mapStreamError,
} from "./errors";

export type StreamProtocol =
  | "openai-chat-completions"
  | "openai-responses"
  | "gemini-generative-language"
  | "anthropic-messages";

export type StreamTransport = "node-http" | "renderer-fetch";

export const MAX_PROVIDER_STREAM_BYTES = 8 * 1024 * 1024;

export interface StreamRequest {
  protocol?: StreamProtocol;
  transport?: StreamTransport;
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (deltaText: string) => void;
}

export interface StreamDiagnostics {
  chunkCount: number;
  byteCount: number;
  firstResponseMs: number;
  firstChunkMs: number | null;
  chunkSpanMs: number;
  maxChunkGapMs: number;
}

export interface StreamResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  diagnostics?: StreamDiagnostics;
}

export type StreamRequester = (request: StreamRequest) => Promise<StreamResponse>;

export interface StreamEvent {
  name?: string;
  data: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function streamUnsupported(message: string): Result<never> {
  return err("E210_MODEL_OUTPUT_INVALID", message);
}

function streamUncertain(message: string): Result<never> {
  return err("E206_PROVIDER_REQUEST_UNCERTAIN", `${message}，结果未知；不会自动重试`, {
    kind: UNCERTAIN_KIND,
  });
}

function parseJsonEvent(raw: string): Result<unknown> {
  if (raw.trim() === "[DONE]") return ok("[DONE]");
  try {
    return ok(JSON.parse(raw));
  } catch {
    return streamUnsupported("Provider 流式事件不是有效 JSON");
  }
}

/**
 * 网关已返回 HTTP 200 后才发生上游错误时，常在流末尾直接追加不带 data: 前缀的错误 JSON
 * （可能是单行，也可能是缩进的多行直到流尾）。仅识别含 error 对象的 JSON，其他裸文本仍报错。
 */
function parseBareError(
  body: string,
  line: string,
  start: number,
): { event: StreamEvent; consumedRest: boolean } | undefined {
  if (!line.trimStart().startsWith("{")) return undefined;
  const single = parseJsonEvent(line);
  const parsed = single.ok ? single : parseJsonEvent(body.slice(start));
  if (!parsed.ok || !asRecord(asRecord(parsed.value)?.error)) return undefined;
  return { event: { name: "error", data: parsed.value }, consumedRest: !single.ok };
}

function forEachLine(
  body: string,
  visitor: (line: string, start: number) => Result<void>,
): Result<void> {
  const length = body.length;
  let start = 0;
  while (start <= length) {
    let end = start;
    while (end < length) {
      const code = body.charCodeAt(end);
      if (code === 10 || code === 13) break;
      end++;
    }
    const line = body.slice(start, end);
    const status = visitor(line, start);
    if (!status.ok) return status;
    if (end >= length) break;
    start = body.charCodeAt(end) === 13 && body.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
  }
  return ok(undefined);
}

/** 判断响应是否为流式帧（SSE 或 NDJSON），避免把完整 JSON 误喂给流式聚合器。 */
export function hasProviderStreamFraming(headers: Record<string, string>, body: string): boolean {
  if (body.trimStart().startsWith("{")) {
    try {
      const payload = asRecord(JSON.parse(body));
      if (payload && (
        (Array.isArray(payload.choices) && payload.choices.some((choice) => asRecord(choice)?.message !== undefined))
        || Array.isArray(payload.candidates)
        || Array.isArray(payload.output)
        || typeof payload.output_text === "string"
        || (payload.type === "message" && Array.isArray(payload.content))
      )) return false;
    } catch {
      // 继续走流式解析（可能是多行 NDJSON 或截断的流帧）
    }
  }
  const contentType = (Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1] ?? "").toLowerCase();
  if (contentType.includes("text/event-stream") || contentType.includes("ndjson")) return true;
  if (/^\s*(?:data|event|id|retry):|^\s*:/m.test(body)) return true;

  const lines = body.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return false;
  return lines.every((line) => {
    try {
      JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  });
}

/** 安全记录流式响应证据（不含正文、头、URL）。 */
export function safeStreamResponseEvidence(
  response: StreamResponse,
  transport: StreamTransport,
): Record<string, unknown> {
  const rawType = (Object.entries(response.headers).find(([key]) => key.toLowerCase() === "content-type")?.[1] ?? "")
    .split(";", 1)[0].trim().toLowerCase();
  const responseContentType = ["text/event-stream", "application/json", "application/x-ndjson"].includes(rawType)
    ? rawType
    : "unknown";
  let framing: "SSE" | "JSON" | "unknown" = "unknown";
  if (/^(?:data|event|id|retry):/m.test(response.body)) framing = "SSE";
  else {
    const trimmed = response.body.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        JSON.parse(response.body);
        framing = "JSON";
      } catch {
        // 保持 unknown
      }
    }
  }
  const finite = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    event: "STREAM_RESPONSE_EVIDENCE",
    transport,
    responseContentType,
    framing,
    dispatchCount: 1,
    chunkCount: finite(response.diagnostics?.chunkCount),
    byteCount: finite(response.diagnostics?.byteCount),
    firstResponseMs: finite(response.diagnostics?.firstResponseMs),
    firstChunkMs: finite(response.diagnostics?.firstChunkMs),
    chunkSpanMs: finite(response.diagnostics?.chunkSpanMs),
    maxChunkGapMs: finite(response.diagnostics?.maxChunkGapMs),
  };
}

/** 解析 SSE 与 NDJSON 流事件，同时识别不带 data: 前缀的裸错误 JSON。 */
export function parseSseEvents(
  body: string,
  onEvent?: (event: StreamEvent) => void,
): Result<StreamEvent[]> {
  let ended = false;
  const hasSseFields = body.startsWith("data:") || body.startsWith("event:") || /^(?:data|event|id|retry):/m.test(body);
  if (!hasSseFields) {
    const events: StreamEvent[] = [];
    const scanned = forEachLine(body, (line, start) => {
      const trimmed = line.trim();
      if (ended || !trimmed || trimmed.startsWith(":")) return ok(undefined);
      const bareError = parseBareError(body, line, start);
      if (bareError) {
        ended = bareError.consumedRest;
        events.push(bareError.event);
        onEvent?.(bareError.event);
        return ok(undefined);
      }
      const parsed = parseJsonEvent(trimmed);
      if (!parsed.ok) return parsed;
      const event = { data: parsed.value };
      events.push(event);
      onEvent?.(event);
      return ok(undefined);
    });
    if (!scanned.ok) return scanned;
    return events.length > 0 ? ok(events) : streamUnsupported("Provider 没有返回流式事件");
  }

  const events: StreamEvent[] = [];
  let eventName: string | undefined;
  let dataLines: string[] = [];
  const flush = (): Result<void> => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return ok(undefined);
    }
    const raw = dataLines.length === 1 ? dataLines[0] : dataLines.join("\n");
    const parsed = parseJsonEvent(raw);
    if (!parsed.ok) return parsed;
    const event = { name: eventName, data: parsed.value };
    events.push(event);
    onEvent?.(event);
    eventName = undefined;
    dataLines = [];
    return ok(undefined);
  };

  const scanned = forEachLine(body, (line, start) => {
    if (ended) return ok(undefined);
    if (line === "") return flush();
    if (line.startsWith(":")) return ok(undefined);
    if (line.startsWith("event:")) {
      if (dataLines.length > 0) {
        const flushed = flush();
        if (!flushed.ok) return flushed;
      }
      eventName = line.slice("event:".length).trim() || undefined;
      return ok(undefined);
    }
    if (line.startsWith("data:")) {
      if (dataLines.length > 0) {
        const candidate = (dataLines.length === 1 ? dataLines[0] : dataLines.join("\n")).trim();
        if (candidate && parseJsonEvent(candidate).ok) {
          const flushed = flush();
          if (!flushed.ok) return flushed;
        }
      }
      dataLines.push(line.slice("data:".length).trimStart());
      return ok(undefined);
    }
    if (line.startsWith("id:") || line.startsWith("retry:")) return ok(undefined);
    const bareError = parseBareError(body, line, start);
    if (bareError) {
      // 出错前的最后一帧可能被截断；明确的上游错误比残帧更有诊断和重试价值。
      if (!flush().ok) dataLines = [];
      ended = bareError.consumedRest;
      events.push(bareError.event);
      onEvent?.(bareError.event);
      return ok(undefined);
    }
    return streamUnsupported("Provider 流式事件包含未知 SSE 字段");
  });
  if (!scanned.ok) return scanned;

  const finalFlush = flush();
  if (!finalFlush.ok) return finalFlush;
  return events.length > 0 ? ok(events) : streamUnsupported("Provider 没有返回流式事件");
}

function textFromDelta(value: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (record) {
    if (record.text !== undefined) return textFromDelta(record.text, depth + 1);
    if (record.value !== undefined) return textFromDelta(record.value, depth + 1);
  }
  if (!Array.isArray(value)) return "";
  return value.map((part) => textFromDelta(part, depth + 1)).join("");
}

/** 按协议从单条已解析的流事件中提取可展示的增量文本。 */
function extractDeltaTextFromEvent(protocol: StreamProtocol, data: Record<string, unknown>, eventName?: string): string {
  const type = typeof data.type === "string" ? data.type : eventName;
  switch (protocol) {
    case "openai-chat-completions": {
      const choice = asRecord(Array.isArray(data.choices) ? data.choices[0] : undefined);
      return textFromDelta(asRecord(choice?.delta)?.content);
    }
    case "openai-responses":
      return type === "response.output_text.delta" ? textFromDelta(data.delta) : "";
    case "gemini-generative-language": {
      const candidate = asRecord(Array.isArray(data.candidates) ? data.candidates[0] : undefined);
      const parts = Array.isArray(asRecord(candidate?.content)?.parts) ? (asRecord(candidate?.content)!.parts as unknown[]) : [];
      return parts.map((p) => (typeof asRecord(p)?.text === "string" ? asRecord(p)!.text as string : "")).join("");
    }
    case "anthropic-messages": {
      if (type !== "content_block_delta") return "";
      const delta = asRecord(data.delta);
      return delta?.type === "text_delta" && typeof delta.text === "string" ? delta.text : "";
    }
  }
}

/** 增量行扫描器：在字节块到达时实时解析 SSE/NDJSON 行并回调 onProgress(deltaText)。 */
export function createProgressTracker(
  protocol: StreamProtocol | undefined,
  onProgress: ((deltaText: string) => void) | undefined,
): ((chunk: string) => void) | undefined {
  if (!protocol || !onProgress) return undefined;
  let buffer = "";
  let eventName: string | undefined;
  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(":")) {
      if (!trimmed) eventName = undefined;
      return;
    }
    if (trimmed.startsWith("event:")) {
      eventName = trimmed.slice("event:".length).trim() || undefined;
      return;
    }
    let payloadText = trimmed;
    if (trimmed.startsWith("data:")) {
      payloadText = trimmed.slice("data:".length).trimStart();
    } else if (trimmed.startsWith("id:") || trimmed.startsWith("retry:")) {
      return;
    }
    if (payloadText === "[DONE]" || !payloadText.startsWith("{")) return;
    try {
      const parsed = asRecord(JSON.parse(payloadText));
      if (!parsed || parsed.error !== undefined || parsed.type === "error") return;
      const delta = extractDeltaTextFromEvent(protocol, parsed, eventName);
      if (delta) onProgress(delta);
    } catch {
      // 多行 JSON 片段留待最终聚合器完整解析
    }
  };
  return (chunk: string) => {
    buffer += chunk;
    let idx = buffer.search(/\r?\n/);
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      const sepLen = buffer[idx] === "\r" && buffer[idx + 1] === "\n" ? 2 : 1;
      buffer = buffer.slice(idx + sepLen);
      processLine(line);
      idx = buffer.search(/\r?\n/);
    }
  };
}

/** 提前识别 Responses / Anthropic 的权威终止帧，避免中转不主动关连接导致挂起。 */
export function createStreamCompletionTracker(
  protocol?: StreamProtocol,
): ((chunk: string) => number | undefined) | undefined {
  if (protocol !== "openai-responses" && protocol !== "anthropic-messages") return undefined;
  let line = "";
  let lines: string[] = [];
  let offset = 0;
  let skipLf = false;
  return (chunk) => {
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index];
      offset++;
      if (skipLf && char === "\n") {
        skipLf = false;
        continue;
      }
      skipLf = false;
      if (char !== "\r" && char !== "\n") {
        line += char;
        continue;
      }
      skipLf = char === "\r";
      if (line) {
        lines.push(line);
        line = "";
        continue;
      }
      const parsed = parseSseEvents(`${lines.join("\n")}\n\n`.replace(/^\uFEFF/, ""));
      lines = [];
      if (parsed.ok && parsed.value.some((event) => {
        const data = asRecord(event.data);
        const type = typeof data?.type === "string" ? data.type : event.name;
        if (protocol === "anthropic-messages") return type === "message_stop" || type === "error";
        return type === "response.completed" || type === "response.done"
          || type === "response.incomplete" || type === "response.failed" || type === "error";
      })) return offset;
    }
    return undefined;
  };
}

function aggregateOpenAIChat(events: StreamEvent[]): Result<unknown> {
  const contentParts: string[] = [];
  let model: unknown;
  let finishReason: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let sawDone = false;

  for (const event of events) {
    if (event.data === "[DONE]") {
      sawDone = true;
      continue;
    }
    const data = asRecord(event.data);
    if (!data) return streamUnsupported("Chat Completions 流式事件不是对象");
    if (data.error !== undefined || data.type === "error" || event.name === "error") {
      return mapStreamError("Chat Completions", "error", data);
    }
    const eventUsage = asRecord(data.usage);
    if (eventUsage) usage = eventUsage;
    if (data.model !== undefined) model = data.model;
    const choice = asRecord(Array.isArray(data.choices) ? data.choices[0] : undefined);
    const deltaText = textFromDelta(asRecord(choice?.delta)?.content);
    if (deltaText) contentParts.push(deltaText);
    if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
  }

  if (!sawDone && !finishReason) return streamUncertain("Chat Completions 流式响应缺少结束事件");
  const response: Record<string, unknown> = {
    choices: [{ message: { content: contentParts.join("") }, finish_reason: finishReason }],
  };
  if (usage) response.usage = usage;
  if (model !== undefined) response.model = model;
  return ok(response);
}

function aggregateOpenAIResponses(events: StreamEvent[]): Result<unknown> {
  let response: Record<string, unknown> | undefined;
  let outputText = "";
  let outputTextDone: string | undefined;
  let terminalStatus: "completed" | "incomplete" | undefined;
  const outputItems = new Map<number, Record<string, unknown>>();
  const originalOutputIndices = new WeakMap<object, number>();
  const annotations: unknown[] = [];
  interface StreamedPart { text: string; done?: string; annotations: unknown[] }
  const streamedParts = new Map<string, Map<number, StreamedPart>>();

  const eventPart = (data: Record<string, unknown>): StreamedPart | undefined => {
    const key = Number.isSafeInteger(data.output_index) && (data.output_index as number) >= 0
      ? `index:${data.output_index}`
      : typeof data.item_id === "string" ? `id:${data.item_id}` : undefined;
    if (!key) return undefined;
    const index = Number.isSafeInteger(data.content_index) && (data.content_index as number) >= 0
      ? data.content_index as number
      : 0;
    let parts = streamedParts.get(key);
    if (!parts) {
      parts = new Map();
      streamedParts.set(key, parts);
    }
    let part = parts.get(index);
    if (!part) {
      part = { text: "", annotations: [] };
      parts.set(index, part);
    }
    return part;
  };

  const mergeEnvelope = (data: Record<string, unknown>): void => {
    const eventResponse = asRecord(data.response)
      ?? (typeof data.status === "string" || Array.isArray(data.output) ? data : undefined);
    if (eventResponse) response = { ...(response ?? {}), ...eventResponse };
  };

  for (const event of events) {
    if (event.data === "[DONE]") continue;
    const data = asRecord(event.data);
    if (!data) return streamUnsupported("Responses 流式事件不是对象");
    const type = typeof data.type === "string" ? data.type : event.name;
    switch (type) {
      case "response.created":
      case "response.in_progress":
        mergeEnvelope(data);
        break;
      case "response.output_text.delta": {
        const part = eventPart(data);
        if (part) part.text += textFromDelta(data.delta);
        else outputText += textFromDelta(data.delta);
        break;
      }
      case "response.output_text.done": {
        const part = eventPart(data);
        if (part) part.done = textFromDelta(data.text ?? data.value);
        else outputTextDone = textFromDelta(data.text ?? data.value);
        break;
      }
      case "response.output_text.annotation.added": {
        const part = eventPart(data);
        if (data.annotation !== undefined) (part?.annotations ?? annotations).push(data.annotation);
        break;
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        const item = asRecord(data.item);
        const index = typeof data.output_index === "number" ? data.output_index : outputItems.size;
        if (item) {
          const merged = { ...(outputItems.get(index) ?? {}), ...item };
          outputItems.set(index, merged);
          originalOutputIndices.set(merged, index);
        }
        break;
      }
      case "response.completed":
      case "response.done":
        terminalStatus = "completed";
        mergeEnvelope(data);
        break;
      case "response.incomplete":
        terminalStatus = "incomplete";
        mergeEnvelope(data);
        break;
      case "response.failed":
      case "error":
        return mapStreamError("Responses", type, data);
      default:
        break;
    }
  }

  if (!terminalStatus) return streamUncertain("Responses 流式响应缺少完成事件");
  const result: Record<string, unknown> = { ...(response ?? {}), status: terminalStatus };
  const envelopeOutput = Array.isArray(result.output) ? result.output : undefined;
  if (outputItems.size > 0 && (!envelopeOutput || envelopeOutput.length === 0)) {
    result.output = [...outputItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  }
  if (!Array.isArray(result.output) && streamedParts.size > 0) result.output = [];
  if (Array.isArray(result.output)) {
    const items = result.output;
    const hasKnownPhase = items.some((item) => {
      const phase = asRecord(item)?.phase;
      return phase === "commentary" || phase === "final_answer";
    });
    if (!hasKnownPhase) {
      for (const key of streamedParts.keys()) {
        if (!key.startsWith("index:")) continue;
        const index = Number(key.slice(6));
        if (!items.some((item, position) => (originalOutputIndices.get(item) ?? position) === index)) {
          const message = { type: "message", content: [] };
          originalOutputIndices.set(message, index);
          items.push(message);
        }
      }
    }
    for (let index = 0; index < items.length; index++) {
      const item = asRecord(items[index]);
      if (!item || item.type !== "message") continue;
      const outputIndex = originalOutputIndices.get(item) ?? index;
      const parts = streamedParts.get(`index:${outputIndex}`)
        ?? (typeof item.id === "string" ? streamedParts.get(`id:${item.id}`) : undefined);
      if (!parts) continue;
      const content = new Map<number, unknown>(
        (Array.isArray(item.content) ? item.content : []).map((part, i) => [i, part]),
      );
      for (const [contentIndex, streamed] of parts) {
        let part = asRecord(content.get(contentIndex));
        if (!part) {
          part = { type: "output_text" };
          content.set(contentIndex, part);
        }
        if (typeof part.text !== "string" || !part.text) part.text = streamed.done ?? streamed.text;
        if (streamed.annotations.length > 0 && !Array.isArray(part.annotations)) {
          part.annotations = streamed.annotations;
        }
      }
      item.content = [...content.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
    }
    result.output = items.filter((item) => item !== undefined);
    if (hasKnownPhase) return ok(result);
  }
  const completedText = textFromDelta(response?.output_text);
  if (!completedText && (outputText || outputTextDone !== undefined)) {
    result.output_text = outputTextDone ?? outputText;
  }
  if (!Array.isArray(result.output) && (outputText || outputTextDone !== undefined)) {
    result.output = [{
      type: "message",
      content: [{ type: "output_text", text: outputTextDone ?? outputText, annotations }],
    }];
  }
  return ok(result);
}

function mergeGeminiMetadata(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...(previous ?? {}) };
  for (const [key, value] of Object.entries(next)) {
    const existing = merged[key];
    if (Array.isArray(existing) && Array.isArray(value)) {
      const seen = new Set(existing.map((item) => JSON.stringify(item)));
      merged[key] = [...existing, ...value.filter((item) => {
        const fingerprint = JSON.stringify(item);
        if (seen.has(fingerprint)) return false;
        seen.add(fingerprint);
        return true;
      })];
    } else if (asRecord(existing) && asRecord(value)) {
      merged[key] = mergeGeminiMetadata(asRecord(existing), asRecord(value)!);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function aggregateGemini(events: StreamEvent[]): Result<unknown> {
  let text = "";
  let modelVersion: unknown;
  let finishReason: string | undefined;
  let groundingMetadata: Record<string, unknown> | undefined;
  let usageMetadata: Record<string, unknown> | undefined;
  let promptFeedback: Record<string, unknown> | undefined;
  let sawCandidate = false;

  for (const event of events) {
    if (event.data === "[DONE]") continue;
    const data = asRecord(event.data);
    if (!data) return streamUnsupported("Gemini 流式事件不是对象");
    if (data.error !== undefined) return mapStreamError("Gemini", "error", data);
    if (data.modelVersion !== undefined) modelVersion = data.modelVersion;
    const candidate = asRecord(Array.isArray(data.candidates) ? data.candidates[0] : undefined);
    if (candidate) {
      sawCandidate = true;
      const parts = Array.isArray(asRecord(candidate.content)?.parts)
        ? (asRecord(candidate.content)!.parts as unknown[])
        : [];
      for (const part of parts) {
        const record = asRecord(part);
        if (typeof record?.text === "string") text += record.text;
      }
      if (typeof candidate.finishReason === "string") finishReason = candidate.finishReason;
      const grounding = asRecord(candidate.groundingMetadata);
      if (grounding) groundingMetadata = mergeGeminiMetadata(groundingMetadata, grounding);
    }
    const eventUsage = asRecord(data.usageMetadata);
    if (eventUsage) usageMetadata = { ...usageMetadata, ...eventUsage };
    const eventFeedback = asRecord(data.promptFeedback);
    if (eventFeedback) promptFeedback = { ...promptFeedback, ...eventFeedback };
  }

  if (!finishReason && !promptFeedback?.blockReason) {
    return streamUncertain("Gemini 流式响应缺少结束原因");
  }
  const candidate: Record<string, unknown> = { content: { parts: [{ text }] }, finishReason };
  if (groundingMetadata) candidate.groundingMetadata = groundingMetadata;
  const response: Record<string, unknown> = { candidates: sawCandidate || finishReason ? [candidate] : [] };
  if (modelVersion !== undefined) response.modelVersion = modelVersion;
  if (usageMetadata) response.usageMetadata = usageMetadata;
  if (promptFeedback) response.promptFeedback = promptFeedback;
  return ok(response);
}

function aggregateAnthropicMessages(events: StreamEvent[]): Result<unknown> {
  let id: string | undefined;
  let model: unknown;
  let stopReason: string | null | undefined;
  let usage: Record<string, unknown> | undefined;
  let sawStop = false;
  interface BlockState {
    base: Record<string, unknown>;
    textParts: string[];
    thinkingParts: string[];
    signatureParts: string[];
    inputJsonParts: string[];
    citations: unknown[];
  }
  const blocks = new Map<number, BlockState>();
  const getBlock = (index: number, initial?: Record<string, unknown>): BlockState => {
    let state = blocks.get(index);
    if (!state) {
      const base: Record<string, unknown> = initial ? { ...initial } : { type: "text" };
      state = {
        base,
        textParts: typeof base.text === "string" && base.text ? [base.text] : [],
        thinkingParts: typeof base.thinking === "string" && base.thinking ? [base.thinking] : [],
        signatureParts: [],
        inputJsonParts: [],
        citations: Array.isArray(base.citations) ? [...base.citations] : [],
      };
      blocks.set(index, state);
    }
    return state;
  };

  for (const event of events) {
    if (event.data === "[DONE]") continue;
    const data = asRecord(event.data);
    if (!data) return streamUnsupported("Anthropic Messages 流式事件不是对象");
    const type = typeof data.type === "string" ? data.type : event.name;
    switch (type) {
      case "error":
        return mapStreamError("Anthropic Messages", "error", data);
      case "ping":
      case "content_block_stop":
        break;
      case "message_start": {
        const message = asRecord(data.message);
        if (message) {
          if (typeof message.id === "string") id = message.id;
          if (message.model !== undefined) model = message.model;
          if (typeof message.stop_reason === "string" || message.stop_reason === null) stopReason = message.stop_reason;
          const startUsage = asRecord(message.usage);
          if (startUsage) usage = { ...(usage ?? {}), ...startUsage };
        }
        break;
      }
      case "content_block_start": {
        const index = typeof data.index === "number" && Number.isSafeInteger(data.index) ? data.index : blocks.size;
        const block = asRecord(data.content_block);
        if (block) getBlock(index, block);
        break;
      }
      case "content_block_delta": {
        const index = typeof data.index === "number" && Number.isSafeInteger(data.index) ? data.index : 0;
        const delta = asRecord(data.delta);
        if (!delta) break;
        const state = getBlock(index);
        if (delta.type === "text_delta" && typeof delta.text === "string") state.textParts.push(delta.text);
        else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") state.thinkingParts.push(delta.thinking);
        else if (delta.type === "signature_delta" && typeof delta.signature === "string") state.signatureParts.push(delta.signature);
        else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") state.inputJsonParts.push(delta.partial_json);
        else if (delta.type === "citations_delta" && delta.citation !== undefined) state.citations.push(delta.citation);
        break;
      }
      case "message_delta": {
        const delta = asRecord(data.delta);
        if (delta && (typeof delta.stop_reason === "string" || delta.stop_reason === null)) stopReason = delta.stop_reason;
        const deltaUsage = asRecord(data.usage);
        if (deltaUsage) usage = { ...(usage ?? {}), ...deltaUsage };
        break;
      }
      case "message_stop":
        sawStop = true;
        break;
      default:
        break;
    }
  }

  if (!sawStop && !stopReason) return streamUncertain("Anthropic Messages 流式响应缺少结束事件");
  const content = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, state]) => {
    const block: Record<string, unknown> = { ...state.base };
    if (block.type === "text") {
      block.text = state.textParts.join("");
      if (state.citations.length > 0) block.citations = state.citations;
    } else if (block.type === "thinking") {
      if (state.thinkingParts.length > 0) block.thinking = state.thinkingParts.join("");
      if (state.signatureParts.length > 0) block.signature = state.signatureParts.join("");
    } else if (state.inputJsonParts.length > 0) {
      try {
        block.input = JSON.parse(state.inputJsonParts.join(""));
      } catch {
        // 保留原始 input
      }
    }
    return block;
  });

  return ok({
    type: "message",
    role: "assistant",
    content,
    ...(id ? { id } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(stopReason !== undefined ? { stop_reason: stopReason } : {}),
    ...(usage ? { usage } : {}),
  });
}

/** 将完整流式响应体按协议聚合为对应协议的标准响应对象。 */
export function aggregateProviderStream(protocol: StreamProtocol, body: string): Result<unknown> {
  const events = parseSseEvents(body);
  if (!events.ok) return events;
  switch (protocol) {
    case "openai-chat-completions":
      return aggregateOpenAIChat(events.value);
    case "openai-responses":
      return aggregateOpenAIResponses(events.value);
    case "gemini-generative-language":
      return aggregateGemini(events.value);
    case "anthropic-messages":
      return aggregateAnthropicMessages(events.value);
  }
}

/** 默认 Node http/https 流式请求器，绕过 Obsidian 渲染进程 CORS 并保持长连接保活。 */
export const requestNodeStream: StreamRequester = (input) =>
  new Promise<StreamResponse>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new ProviderAbortError(input.signal.reason));
      return;
    }
    const startedAt = Date.now();
    let firstResponseMs = 0;
    let firstChunkMs: number | null = null;
    let lastChunkMs = 0;
    let maxChunkGapMs = 0;
    let chunkCount = 0;
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let responseStarted = false;
    let responseEnded = false;
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    const decodedParts: string[] = [];
    let totalBytes = 0;
    const terminal = createStreamCompletionTracker(input.protocol);
    const progress = createProgressTracker(input.protocol, input.onProgress);
    const decoder = new TextDecoder();

    const cleanup = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (input.signal && abortHandler) {
        input.signal.removeEventListener("abort", abortHandler);
        abortHandler = undefined;
      }
    };

    const settleResolve = (value: StreamResponse): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const settleReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      request?.destroy();
      response?.destroy();
      reject(error);
    };

    const armTimeout = (): void => {
      if (settled) return;
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(() => {
        settleReject(new ProviderTimeoutError(input.timeoutMs, responseStarted ? "after-response" : "before-response"));
      }, input.timeoutMs);
    };

    const failNetwork = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      settleReject(new ProviderNetworkError(responseStarted ? "after-response" : "before-response", message, error));
    };

    const toHeaders = (incoming: IncomingMessage): Record<string, string> => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) headers[key] = value.join(", ");
        else if (value !== undefined) headers[key] = value;
      }
      return headers;
    };

    const joinBody = (flush: boolean): string => {
      if (flush) {
        const tail = decoder.decode();
        if (tail) decodedParts.push(tail);
      }
      return decodedParts.length === 1 ? decodedParts[0] : decodedParts.join("");
    };

    const makeDiagnostics = (): StreamDiagnostics => ({
      chunkCount,
      byteCount: totalBytes,
      firstResponseMs,
      firstChunkMs,
      chunkSpanMs: firstChunkMs === null ? 0 : lastChunkMs - firstChunkMs,
      maxChunkGapMs,
    });

    const handleResponse = (incoming: IncomingMessage): void => {
      responseStarted = true;
      firstResponseMs = Date.now() - startedAt;
      response = incoming;
      armTimeout();

      incoming.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        armTimeout();
        const byteLength = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
        const now = Date.now() - startedAt;
        if (firstChunkMs !== null) maxChunkGapMs = Math.max(maxChunkGapMs, now - lastChunkMs);
        firstChunkMs ??= now;
        lastChunkMs = now;
        chunkCount++;
        totalBytes += byteLength;
        if (totalBytes > MAX_PROVIDER_STREAM_BYTES) {
          settleReject(new ProviderNetworkError("after-response", "STREAM_SIZE_LIMIT"));
          return;
        }
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        if (text) {
          decodedParts.push(text);
          if ((incoming.statusCode ?? 0) >= 200 && (incoming.statusCode ?? 0) < 300) {
            progress?.(text);
          }
        }
        const end = terminal?.(text);
        if (end !== undefined && (incoming.statusCode ?? 0) >= 200 && (incoming.statusCode ?? 0) < 300) {
          responseEnded = true;
          settleResolve({
            status: incoming.statusCode ?? 0,
            headers: toHeaders(incoming),
            body: joinBody(false).slice(0, end),
            diagnostics: makeDiagnostics(),
          });
          incoming.destroy();
          request?.destroy();
        }
      });

      incoming.once("end", () => {
        responseEnded = true;
        settleResolve({
          status: incoming.statusCode ?? 0,
          headers: toHeaders(incoming),
          body: joinBody(true),
          diagnostics: makeDiagnostics(),
        });
      });
      incoming.once("aborted", () => failNetwork(new Error("Provider response was aborted")));
      incoming.once("error", failNetwork);
      incoming.once("close", () => {
        if (!responseEnded) failNetwork(new Error("Provider response closed before completion"));
      });
    };

    try {
      const url = new URL(input.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`Unsupported provider URL protocol: ${url.protocol}`);
      }
      const options: http.RequestOptions = {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          ...input.headers,
          Accept: input.headers.Accept ?? "text/event-stream",
          "Accept-Encoding": input.headers["Accept-Encoding"] ?? "identity",
          Connection: input.headers.Connection ?? "keep-alive",
        },
      };
      const transport = url.protocol === "https:" ? https : http;
      request = transport.request(options, handleResponse);
      request.once("error", failNetwork);
      request.once("close", () => {
        if (!responseStarted && !settled) failNetwork(new Error("Provider request closed before response"));
      });

      abortHandler = () => settleReject(new ProviderAbortError(input.signal?.reason));
      input.signal?.addEventListener("abort", abortHandler, { once: true });
      if (input.signal?.aborted) {
        settleReject(new ProviderAbortError(input.signal.reason));
        return;
      }
      armTimeout();
      request.write(input.body);
      request.end();
    } catch (error) {
      failNetwork(error);
    }
  });

const FORBIDDEN_FETCH_HEADERS =
  /^(?:accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|permissions-policy|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|proxy-.*|sec-.*)$/i;

/** 显式选择的 renderer fetch 流式通道（受 CORS 约束，仅当用户主动切换时使用）。 */
export function createRendererStreamRequester(
  fetcher: typeof window.fetch,
  limits: { totalTimeoutMs?: number; maxBytes?: number } = {},
): StreamRequester {
  return (input) => new Promise<StreamResponse>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new ProviderAbortError(input.signal.reason));
      return;
    }
    const controller = new AbortController();
    const startedAt = Date.now();
    let firstResponseMs = 0;
    let firstChunkMs: number | null = null;
    let lastChunkMs = 0;
    let maxChunkGapMs = 0;
    let chunkCount = 0;
    let phase: "before-response" | "after-response" = "before-response";
    let bytes = 0;
    let settled = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let total: ReturnType<typeof setTimeout> | undefined;
    const bodyParts: string[] = [];

    const cleanup = (): void => {
      if (idle !== undefined) clearTimeout(idle);
      if (total !== undefined) clearTimeout(total);
      input.signal?.removeEventListener("abort", abort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      void reader?.cancel().catch(() => undefined);
      reject(error);
    };
    const abort = (): void => fail(new ProviderAbortError(input.signal?.reason ?? "cancelled"));
    const resetIdle = (): void => {
      if (idle !== undefined) clearTimeout(idle);
      idle = setTimeout(() => fail(new ProviderTimeoutError(input.timeoutMs, phase, "idle")), input.timeoutMs);
    };

    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) {
      abort();
      return;
    }

    void (async () => {
      try {
        const url = new URL(input.url);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
          throw new Error("Invalid stream URL");
        }
        if (Object.keys(input.headers).some((key) => FORBIDDEN_FETCH_HEADERS.test(key))) {
          throw new Error("Forbidden header for renderer fetch");
        }
        resetIdle();
        const totalMs = limits.totalTimeoutMs ?? input.timeoutMs;
        total = setTimeout(() => fail(new ProviderTimeoutError(totalMs, phase, "total")), totalMs);

        const response = await fetcher(input.url, {
          method: "POST",
          headers: { ...input.headers, Accept: "text/event-stream" },
          body: input.body,
          mode: "cors",
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        });
        if (settled) {
          void response.body?.cancel().catch(() => undefined);
          return;
        }
        firstResponseMs = Date.now() - startedAt;
        phase = "after-response";
        resetIdle();
        if (response.type === "opaque" || response.type === "opaqueredirect" || response.status === 0 || !response.body) {
          throw new Error("Opaque or empty response body");
        }
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const terminal = createStreamCompletionTracker(input.protocol);
        const progress = createProgressTracker(input.protocol, input.onProgress);
        let terminalReached = false;
        let joinedBody: string | undefined;

        while (!settled) {
          const part = await reader.read();
          if (settled) return;
          if (part.done) break;
          if (!part.value.byteLength) continue;
          const now = Date.now() - startedAt;
          if (firstChunkMs !== null) maxChunkGapMs = Math.max(maxChunkGapMs, now - lastChunkMs);
          firstChunkMs ??= now;
          lastChunkMs = now;
          chunkCount++;
          bytes += part.value.byteLength;
          if (bytes > (limits.maxBytes ?? MAX_PROVIDER_STREAM_BYTES)) {
            fail(new ProviderNetworkError(phase, "STREAM_SIZE_LIMIT"));
            return;
          }
          resetIdle();
          const text = decoder.decode(part.value, { stream: true });
          if (text) {
            bodyParts.push(text);
            if (response.status >= 200 && response.status < 300) progress?.(text);
          }
          const end = terminal?.(text);
          if (end !== undefined && response.status >= 200 && response.status < 300) {
            terminalReached = true;
            const current = bodyParts.length === 1 ? bodyParts[0] : bodyParts.join("");
            joinedBody = current.slice(0, end);
            void reader.cancel().catch(() => undefined);
            break;
          }
        }
        if (settled) return;
        if (!terminalReached) {
          const tail = decoder.decode();
          if (tail) bodyParts.push(tail);
          joinedBody = bodyParts.length === 1 ? bodyParts[0] : bodyParts.join("");
        }
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => { headers[key] = value; });
        settled = true;
        cleanup();
        if (terminalReached) controller.abort();
        resolve({
          status: response.status,
          headers,
          body: joinedBody ?? "",
          diagnostics: {
            chunkCount,
            byteCount: bytes,
            firstResponseMs,
            firstChunkMs,
            chunkSpanMs: firstChunkMs === null ? 0 : lastChunkMs - firstChunkMs,
            maxChunkGapMs,
          },
        });
      } catch {
        fail(new ProviderNetworkError(phase, phase === "before-response" ? "FETCH_REJECTED" : "READ_FAILED"));
      } finally {
        try {
          reader?.releaseLock();
        } catch {
          // 忽略已取消流上的释放异常
        }
      }
    })();
  });
}
