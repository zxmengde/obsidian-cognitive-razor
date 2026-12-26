import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createDefaultSettings } from "../shared/types";
import type { ChatRequest, PluginSettings, ProviderConfig } from "../shared/types";
import {
  ANTHROPIC_API_VERSION,
  EMBEDDING_RETRY_BASE_DELAY_MS,
  LlmClient,
  OVERLOAD_BASE_DELAY_MS,
  UNCERTAIN_KIND,
  UPSTREAM_OVERLOADED_KIND,
  aggregateProviderStream,
  buildChatRequestPlan,
  buildEmbedRequestPlan,
  buildJsonSchemaResponseFormat,
  calculateRetryDelayMs,
  createProgressTracker,
  createRendererStreamRequester,
  hasProviderStreamFraming,
  mapHttpError,
  parseAnthropicMessagesResponse,
  parseGeminiGenerateResponse,
  parseOpenAIChatResponse,
  parseOpenAIEmbedResponse,
  parseOpenAIResponsesResponse,
  requestNodeStream,
  resolveTaskConfig,
  sanitizeProviderErrorDetail,
  validateChatParameters,
} from "./index";

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    apiKey: "sk-test-secret-123456",
    baseUrl: "https://api.example.com",
    apiFormat: "openai-chat-completions",
    embeddingApiFormat: "openai-embeddings",
    defaultChatModel: "model-chat",
    defaultEmbedModel: "model-embed",
    enabled: true,
    capabilities: {
      temperature: true,
      topP: true,
      reasoning: true,
      nativeWebSearch: true,
      promptCaching: true,
      responseContinuation: true,
    },
    parameters: {
      temperature: 0.4,
      topP: 0.9,
      reasoning_effort: "medium",
      serviceTier: "standard",
      maxTokens: 2048,
      embeddingDimension: 1536,
    },
    ...overrides,
  };
}

function makeSettings(overrides: Partial<PluginSettings> = {}): PluginSettings {
  const base = createDefaultSettings();
  return {
    ...base,
    providers: { primary: makeProvider() },
    defaultProviderId: "primary",
    ...overrides,
  };
}

const sampleSchema = buildJsonSchemaResponseFormat("test_schema", {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
});

describe("resolveTaskConfig", () => {
  it("inherits default provider and default models (chat vs index)", () => {
    const settings = makeSettings();
    const write = resolveTaskConfig(settings, "write");
    expect(write.ok).toBe(true);
    if (write.ok) {
      expect(write.value.providerId).toBe("primary");
      expect(write.value.model).toBe("model-chat");
      expect(write.value.embeddingDimension).toBeUndefined();
      expect(write.value.serviceTier).toBe("standard");
    }

    const index = resolveTaskConfig(settings, "index");
    expect(index.ok).toBe(true);
    if (index.ok) {
      expect(index.value.providerId).toBe("primary");
      expect(index.value.model).toBe("model-embed");
      expect(index.value.embeddingDimension).toBe(1536);
      expect(index.value.serviceTier).toBeUndefined();
    }
  });

  it("preserves explicit provider and never silently falls back", () => {
    const settings = makeSettings({
      providers: {
        primary: makeProvider(),
        disabledOne: makeProvider({ enabled: false }),
        noKeyOfficial: makeProvider({ apiKey: "", baseUrl: "https://api.openai.com/v1" }),
        disabledChat: makeProvider({ apiFormat: "disabled", embeddingApiFormat: "disabled" }),
      },
      taskModels: {
        ...createDefaultSettings().taskModels,
        define: { providerId: "missing", model: "" },
        tag: { providerId: "disabledOne", model: "" },
        write: { providerId: "noKeyOfficial", model: "" },
        verify: { providerId: "disabledChat", model: "" },
        index: { providerId: "disabledChat", model: "" },
      },
    });

    const rMissing = resolveTaskConfig(settings, "define");
    expect(rMissing.ok).toBe(false);
    if (!rMissing.ok) expect(rMissing.error.code).toBe("E201_PROVIDER_UNAVAILABLE");

    const rDisabled = resolveTaskConfig(settings, "tag");
    expect(rDisabled.ok).toBe(false);
    if (!rDisabled.ok) expect(rDisabled.error.code).toBe("E201_PROVIDER_UNAVAILABLE");

    const rNoKey = resolveTaskConfig(settings, "write");
    expect(rNoKey.ok).toBe(false);
    if (!rNoKey.ok) expect(rNoKey.error.code).toBe("E201_PROVIDER_UNAVAILABLE");

    const rNoChat = resolveTaskConfig(settings, "verify");
    expect(rNoChat.ok).toBe(false);
    if (!rNoChat.ok) expect(rNoChat.error.code).toBe("E102_CONFIG_ERROR");

    const rNoEmbed = resolveTaskConfig(settings, "index");
    expect(rNoEmbed.ok).toBe(false);
    if (!rNoEmbed.ok) expect(rNoEmbed.error.code).toBe("E102_CONFIG_ERROR");
  });

  it("allows unauthenticated custom local endpoint and returns E102 when providerId empty", () => {
    const localSettings = makeSettings({
      providers: { local: makeProvider({ apiKey: "", baseUrl: "http://localhost:11434/v1" }) },
      defaultProviderId: "local",
    });
    expect(resolveTaskConfig(localSettings, "define").ok).toBe(true);

    const emptySettings = makeSettings({ defaultProviderId: "" });
    const res = resolveTaskConfig(emptySettings, "define");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("E102_CONFIG_ERROR");
  });

  it("applies 3-state parameter merge (undefined inherit, null omit, value override) and capability gating", () => {
    const settings = makeSettings({
      providers: {
        anthropic: makeProvider({
          apiFormat: "anthropic-messages",
          defaultChatModel: "claude-sonnet-4-5",
          parameters: {
            temperature: 0.5,
            topP: 0.8,
            reasoning_effort: "high",
            maxTokens: 4096,
            serviceTier: "flex",
          },
        }),
      },
      defaultProviderId: "anthropic",
      taskModels: {
        ...createDefaultSettings().taskModels,
        write: {
          providerId: "anthropic",
          model: "gpt-4o-via-anthropic", // 绝不按模型名猜协议
          capabilities: { reasoning: false, temperature: true, topP: false },
          parameters: {
            temperature: undefined, // inherit 0.5
            topP: null,             // explicit omit
            maxTokens: 8192,        // override
            serviceTier: null,      // explicit omit
          },
        },
      },
    });

    const resolved = resolveTaskConfig(settings, "write");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.provider.apiFormat).toBe("anthropic-messages");
      expect(resolved.value.temperature).toBe(0.5);
      expect(resolved.value.topP).toBeUndefined();
      expect(resolved.value.reasoningEffort).toBeUndefined();
      expect(resolved.value.maxTokens).toBe(8192);
      expect(resolved.value.serviceTier).toBeUndefined();
      expect(resolved.value.capabilities.promptCaching).toBe(true);
      expect(resolved.value.capabilities.responseContinuation).toBe(false);
    }
  });

  it("suppresses sampling when reasoning effort is active on OpenAI", () => {
    const settings = makeSettings();
    const resolved = resolveTaskConfig(settings, "write");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.reasoningEffort).toBe("medium");
      expect(resolved.value.temperature).toBeUndefined();
      expect(resolved.value.topP).toBeUndefined();
      expect(resolved.value.capabilities.nativeWebSearch).toBe(false);
      expect(resolved.value.capabilities.promptCaching).toBe(false);
      expect(resolved.value.capabilities.responseContinuation).toBe(false);
    }
  });
});

describe("protocols request building & response parsing", () => {
  it("builds and parses openai-chat-completions (reasoning vs non-reasoning & stream_options)", () => {
    const provider = makeProvider({ baseUrl: "https://api.openai.com" });
    const reqReasoning: ChatRequest = {
      providerId: "p",
      model: "o3-mini",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.7,
      maxTokens: 1000,
      reasoning_effort: "high",
      serviceTier: "standard",
      response_format: sampleSchema,
    };
    const plan = buildChatRequestPlan("openai-chat-completions", reqReasoning, provider, true);
    expect(plan.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(plan.headers.Authorization).toBe("Bearer sk-test-secret-123456");
    expect(plan.body.service_tier).toBe("default");
    expect(plan.body.reasoning_effort).toBe("high");
    expect(plan.body.max_completion_tokens).toBe(1000);
    expect(plan.body.max_tokens).toBeUndefined();
    expect(plan.body.temperature).toBeUndefined();
    expect(plan.body.stream).toBe(true);
    expect(plan.body.stream_options).toEqual({ include_usage: true });
    expect(plan.body.response_format).toEqual(sampleSchema);

    const nonReasoning = buildChatRequestPlan("openai-chat-completions", {
      providerId: "p",
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.3,
      maxTokens: 512,
      serviceTier: "flex",
    }, provider, false);
    expect(nonReasoning.body.max_tokens).toBe(512);
    expect(nonReasoning.body.temperature).toBe(0.3);
    expect(nonReasoning.body.service_tier).toBe("flex");
    expect(nonReasoning.body.stream).toBeUndefined();

    const parsed = parseOpenAIChatResponse({
      model: "gpt-4o",
      service_tier: "default",
      choices: [{ message: { content: '{"answer":"ok"}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.content).toBe('{"answer":"ok"}');
      expect(parsed.value.tokensUsed).toBe(15);
      expect(parsed.value.cacheReadTokens).toBe(4);
      expect(parsed.value.reportedServiceTier).toBe("default");
    }
  });

  it("builds openai-responses with previous_response_id OR responsesInput (never both)", () => {
    const provider = makeProvider({ apiFormat: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const withPrev = buildChatRequestPlan("openai-responses", {
      providerId: "p",
      model: "gpt-5",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
      previousResponseId: "resp_1",
      responsesInput: [{ role: "user", content: "should-be-ignored" }],
      promptCacheKey: "ck_1",
      promptCacheMode: "explicit",
      promptCacheTtl: "30m",
      serviceTier: "standard",
      reasoning_effort: "low",
      maxTokens: 2048,
      response_format: sampleSchema,
      webSearch: { purpose: "verify" },
    }, provider, true);

    expect(withPrev.url).toBe("https://api.openai.com/v1/responses");
    expect(withPrev.body.previous_response_id).toBe("resp_1");
    expect(withPrev.body.service_tier).toBe("default");
    expect(withPrev.body.reasoning).toEqual({ effort: "low" });
    expect(withPrev.body.max_output_tokens).toBe(2048);
    expect(withPrev.body.prompt_cache_key).toBe("ck_1");
    expect(withPrev.body.prompt_cache_options).toEqual({ mode: "explicit", ttl: "30m" });
    expect(withPrev.body.tools).toEqual([{ type: "web_search" }]);
    expect(withPrev.body.tool_choice).toBe("required");
    expect((withPrev.body.text as { format: { type: string; strict: boolean } }).format.type).toBe("json_schema");
    expect(JSON.stringify(withPrev.body.input)).not.toContain("should-be-ignored");

    const withReplay = buildChatRequestPlan("openai-responses", {
      providerId: "p",
      model: "gpt-5",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
      responsesInput: [{ role: "user", content: "replay-msg" }],
    }, provider, false);
    expect(withReplay.body.previous_response_id).toBeUndefined();
    expect(withReplay.body.input).toEqual([{ role: "user", content: "replay-msg" }]);

    const parsed = parseOpenAIResponsesResponse({
      id: "resp_2",
      status: "completed",
      output: [
        { type: "web_search_call", status: "completed" },
        { type: "message", phase: "commentary", content: [{ type: "output_text", text: "thinking..." }] },
        {
          type: "message",
          phase: "final_answer",
          content: [{
            type: "output_text",
            text: "最终答案",
            annotations: [{ type: "url_citation", url: "https://example.org/doc?utm_source=x", title: "Doc", start_index: 0, end_index: 4 }],
          }],
        },
      ],
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 50 } },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.content).toBe("最终答案");
      expect(parsed.value.responseId).toBe("resp_2");
      expect(parsed.value.webSearchUsed).toBe(true);
      expect(parsed.value.citations).toEqual([
        { url: "https://example.org/doc", title: "Doc", startIndex: 0, endIndex: 4 },
      ]);
      expect(parsed.value.cacheReadTokens).toBe(50);
    }
  });

  it("drops gemini thought parts from progress, streamed and plain responses", () => {
    const body = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Reviewing the note.\\n\\n","thought":true}]}}]}',
      'data: {"candidates":[{"content":{"parts":[{"text":"思考","thought":true},{"text":"结论"}]}}]}',
      'data: {"candidates":[{"content":{"parts":[{"text":"正确。"}]},"finishReason":"STOP"}]}',
      "",
    ].join("\n");
    const deltas: string[] = [];
    createProgressTracker("gemini-generative-language", (d) => deltas.push(d))?.(body);
    expect(deltas.join("")).toBe("结论正确。");
    const streamed = aggregateProviderStream("gemini-generative-language", body);
    expect(streamed.ok).toBe(true);
    if (streamed.ok) {
      const parsed = parseGeminiGenerateResponse(streamed.value);
      expect(parsed.ok && parsed.value.content).toBe("结论正确。");
    }

    const plain = parseGeminiGenerateResponse({
      candidates: [{
        content: { parts: [{ text: "Reviewing.", thought: true }, { text: "结论正确。" }] },
        finishReason: "STOP",
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://example.edu/paper", title: "Paper" } }],
          groundingSupports: [{
            segment: { partIndex: 1, startIndex: 0, endIndex: 6, text: "结论" },
            groundingChunkIndices: [0],
          }],
        },
      }],
    });
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(plain.value.content).toBe("结论正确。");
      expect(plain.value.citations).toContainEqual({ url: "https://example.edu/paper", title: "Paper", startIndex: 0, endIndex: 2 });
    }
  });

  it("builds gemini requests with uppercase serviceTier and converts UTF-8 citation offsets", () => {
    const provider = makeProvider({ apiFormat: "gemini-generative-language", baseUrl: "https://generativelanguage.googleapis.com" });
    const plan = buildChatRequestPlan("gemini-generative-language", {
      providerId: "p",
      model: "gemini-2.5-pro",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
      ],
      maxTokens: 4096,
      thinkingLevel: "high",
      thinkingBudget: 2048,
      serviceTier: "flex",
      response_format: sampleSchema,
      webSearch: { purpose: "write" },
    }, provider, true);

    expect(plan.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
    expect(plan.headers["x-goog-api-key"]).toBe("sk-test-secret-123456");
    expect(plan.body.serviceTier).toBe("FLEX");
    expect(plan.body.tools).toEqual([{ google_search: {} }]);
    const genCfg = plan.body.generationConfig as Record<string, unknown>;
    expect(genCfg.responseMimeType).toBe("application/json");
    expect(genCfg.responseJsonSchema).toEqual(sampleSchema.json_schema.schema);
    expect(genCfg.maxOutputTokens).toBe(4096);
    expect(genCfg.thinkingConfig).toEqual({ thinkingLevel: "high", thinkingBudget: 2048 });

    // UTF-8 byte offsets for multibyte Chinese text: "中文" = 6 bytes, "结论" = 6 bytes
    const content = "中文结论。";
    const parsed = parseGeminiGenerateResponse({
      modelVersion: "gemini-2.5-pro",
      candidates: [{
        content: { parts: [{ text: content }] },
        finishReason: "STOP",
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://example.edu/paper", title: "Paper" } }],
          groundingSupports: [{
            segment: { startIndex: 6, endIndex: 12, text: "结论" },
            groundingChunkIndices: [0],
          }],
        },
      }],
      usageMetadata: {
        promptTokenCount: 20,
        candidatesTokenCount: 10,
        totalTokenCount: 30,
        cachedContentTokenCount: 8,
        serviceTier: "FLEX",
      },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.content).toBe(content);
      expect(parsed.value.webSearchUsed).toBe(true);
      expect(parsed.value.reportedServiceTier).toBe("FLEX");
      expect(parsed.value.cacheReadTokens).toBe(8);
      expect(parsed.value.citations).toContainEqual({
        url: "https://example.edu/paper",
        title: "Paper",
        startIndex: 2,
        endIndex: 4,
      });
    }
  });

  it("builds anthropic requests with/without /v1, cache_control, adaptive/enabled thinking, and normalized usage", () => {
    const withoutV1 = makeProvider({ apiFormat: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
    const withV1 = makeProvider({ apiFormat: "anthropic-messages", baseUrl: "https://proxy.example.com/v1/" });
    const planA = buildChatRequestPlan("anthropic-messages", {
      providerId: "p",
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "part1" },
        { role: "user", content: "part2" },
      ],
      reasoning_effort: "high",
      response_format: sampleSchema,
      capabilities: {
        temperature: false, topP: false, reasoning: true,
        nativeWebSearch: false, promptCaching: true, responseContinuation: false,
      },
    }, withoutV1, true);
    expect(planA.url).toBe("https://api.anthropic.com/v1/messages");
    expect(planA.headers["anthropic-version"]).toBe(ANTHROPIC_API_VERSION);
    expect(planA.headers["x-api-key"]).toBe("sk-test-secret-123456");
    expect(planA.body.thinking).toEqual({ type: "adaptive" });
    expect(planA.body.output_config).toEqual({
      effort: "high",
      format: { type: "json_schema", schema: sampleSchema.json_schema.schema },
    });
    expect(planA.body.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "5m" } },
    ]);
    expect(planA.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "part1\n\npart2", cache_control: { type: "ephemeral", ttl: "5m" } }] },
    ]);

    const planB = buildChatRequestPlan("anthropic-messages", {
      providerId: "p",
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "hi" }],
      thinkingBudget: 2048,
    }, withV1, false);
    expect(planB.url).toBe("https://proxy.example.com/v1/messages");
    expect(planB.body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(planB.body.max_tokens).toBeGreaterThan(2048);

    const parsed = parseAnthropicMessagesResponse({
      id: "msg_1",
      type: "message",
      content: [{
        type: "text",
        text: "答案",
        citations: [{ type: "web_search_result_location", url: "https://example.com/a", title: "A" }],
      }],
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.inputTokens).toBe(150);
      expect(parsed.value.outputTokens).toBe(25);
      expect(parsed.value.tokensUsed).toBe(175);
      expect(parsed.value.cacheReadTokens).toBe(40);
      expect(parsed.value.cacheWriteTokens).toBe(10);
      expect(parsed.value.webSearchUsed).toBe(true);
    }
  });

  it("builds and parses openai-embeddings with optional dimensions", () => {
    const plan = buildEmbedRequestPlan(
      { providerId: "p", model: "text-embedding-3-small", input: "hello", dimensions: 512 },
      makeProvider({ baseUrl: "https://api.openai.com" }),
    );
    expect(plan.url).toBe("https://api.openai.com/v1/embeddings");
    expect(plan.body).toEqual({ model: "text-embedding-3-small", input: "hello", dimensions: 512 });

    const parsed = parseOpenAIEmbedResponse({ data: [{ embedding: [0.1, -0.2, 0.3] }], usage: { prompt_tokens: 2, total_tokens: 2 } });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.embedding).toEqual([0.1, -0.2, 0.3]);
      expect(parsed.value.tokensUsed).toBe(2);
    }
  });

  it("validates protocol-specific chat parameters", () => {
    expect(validateChatParameters({
      providerId: "p", model: "gpt-4o", messages: [], webSearch: { purpose: "write" },
    }, "openai-chat-completions").ok).toBe(false);

    expect(validateChatParameters({
      providerId: "p", model: "claude", messages: [], serviceTier: "flex",
    }, "anthropic-messages").ok).toBe(false);

    expect(validateChatParameters({
      providerId: "p", model: "claude", messages: [], temperature: 0.5, topP: 0.9,
    }, "anthropic-messages").ok).toBe(false);

    expect(validateChatParameters({
      providerId: "p", model: "claude", messages: [], thinkingBudget: 2048, maxTokens: 1024,
    }, "anthropic-messages").ok).toBe(false);

    expect(validateChatParameters({
      providerId: "p", model: "gemini-2.5-pro", messages: [], reasoning_effort: "high",
    }, "gemini-generative-language").ok).toBe(false);
  });
});

describe("errors & retry classification", () => {
  it("distinguishes 403 quota/access denied from invalid key and 401", () => {
    const r401 = mapHttpError(401, JSON.stringify({ error: { message: "bad key sk-secret-abc" } }), "sk-secret-abc");
    expect(r401.error.code).toBe("E203_AUTH_FAILED");
    expect(JSON.stringify(r401.error.details)).not.toContain("sk-secret-abc");

    const r403Quota = mapHttpError(403, JSON.stringify({ error: { message: "Monthly spend cap reached" } }));
    expect(r403Quota.error.code).toBe("E209_PROVIDER_ACCESS_DENIED");

    const r403InvalidKey = mapHttpError(403, JSON.stringify({ error: { message: "Invalid API key provided" } }));
    expect(r403InvalidKey.error.code).toBe("E203_AUTH_FAILED");

    const r403Generic = mapHttpError(403, JSON.stringify({ error: { message: "Model access denied" } }));
    expect(r403Generic.error.code).toBe("E209_PROVIDER_ACCESS_DENIED");
  });

  it("retries structured overload 503 / 429 with 5s/10s backoff, marks plain 502/503/504/524 uncertain", () => {
    const r429 = mapHttpError(429, JSON.stringify({ error: { message: "rate limited" } }));
    expect(r429.error.code).toBe("E202_RATE_LIMITED");
    expect(calculateRetryDelayMs(r429.error, 1)).toBe(OVERLOAD_BASE_DELAY_MS);
    expect(calculateRetryDelayMs(r429.error, 2)).toBe(OVERLOAD_BASE_DELAY_MS * 2);

    const r503Overload = mapHttpError(503, JSON.stringify({ error: { status: "UNAVAILABLE", message: "The model is overloaded. Please try again later." } }));
    expect(r503Overload.error.code).toBe("E204_PROVIDER_ERROR");
    expect((r503Overload.error.details as { kind?: string }).kind).toBe(UPSTREAM_OVERLOADED_KIND);
    expect(calculateRetryDelayMs(r503Overload.error, 1)).toBe(5_000);
    expect(calculateRetryDelayMs(r503Overload.error, 2)).toBe(10_000);

    for (const status of [408, 502, 503, 504, 524]) {
      const r = mapHttpError(status, status === 503 ? "Service Unavailable" : "<html>502</html>");
      expect(r.error.code).toBe("E206_PROVIDER_REQUEST_UNCERTAIN");
      expect((r.error.details as { kind?: string }).kind).toBe(UNCERTAIN_KIND);
    }
  });

  it("parses Retry-After delta-seconds and HTTP-date, clamps valid values, and ignores invalid headers", () => {
    const now = Date.parse("2026-12-26T12:00:00.000Z");
    const limited = (value: string) => mapHttpError(429, "", undefined, { "Retry-After": value }, now).error;
    expect(limited("0").details).toMatchObject({ retryAfterMs: 1_000 });
    expect(limited("999999").details).toMatchObject({ retryAfterMs: 120_000 });
    expect(limited("Sat, 26 Dec 2026 11:59:00 GMT").details).toMatchObject({ retryAfterMs: 1_000 });
    for (const value of ["", "not-a-date", "-1", "1.5", "1e2", "10 seconds"]) {
      expect(limited(value).details).not.toHaveProperty("retryAfterMs");
    }

    expect(calculateRetryDelayMs(limited(" 30 "), 1)).toBe(30_000);
    expect(calculateRetryDelayMs(limited("30"), 2)).toBe(30_000);
    expect(calculateRetryDelayMs(limited("2"), 2)).toBe(10_000);

    const r503 = mapHttpError(
      503,
      JSON.stringify({ error: { status: "UNAVAILABLE", message: "overloaded" } }),
      undefined,
      { "retry-after": "Sat, 26 Dec 2026 12:00:45 GMT" },
      now,
    );
    expect((r503.error.details as { retryAfterMs?: number }).retryAfterMs).toBe(45_000);
    expect(calculateRetryDelayMs(r503.error, 1)).toBe(45_000);

    const gateway = mapHttpError(503, "gateway", undefined, { "Retry-After": "30" });
    expect(gateway.error.code).toBe("E206_PROVIDER_REQUEST_UNCERTAIN");
    expect(gateway.error.details).not.toHaveProperty("retryAfterMs");
  });

  it("sanitizes API keys and URL query strings out of error details", () => {
    const cleaned = sanitizeProviderErrorDetail(
      "failed key=my-secret-999 https://host.test/v1/chat?key=query-secret Bearer token-abc",
      "my-secret-999",
    );
    expect(cleaned).not.toContain("my-secret-999");
    expect(cleaned).not.toContain("query-secret");
    expect(cleaned).not.toContain("token-abc");
  });
});

describe("streaming codec, bare error JSON & live deltas", () => {
  it("parses SSE/NDJSON and emits live deltaText for all 4 protocols", () => {
    const chatDeltas: string[] = [];
    const chatBody = [
      'data: {"choices":[{"delta":{"content":"你"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const chatTracker = createProgressTracker("openai-chat-completions", (d) => chatDeltas.push(d));
    chatTracker?.(chatBody);
    expect(chatDeltas).toEqual(["你", "好"]);
    expect(aggregateProviderStream("openai-chat-completions", chatBody).ok).toBe(true);

    const respDeltas: string[] = [];
    const respBody = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"hi"}',
      "",
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"r1","status":"completed"}}',
      "",
    ].join("\n");
    createProgressTracker("openai-responses", (d) => respDeltas.push(d))?.(respBody);
    expect(respDeltas).toEqual(["hi"]);
    expect(aggregateProviderStream("openai-responses", respBody).ok).toBe(true);

    const gemDeltas: string[] = [];
    const gemBody = [
      'data: {"candidates":[{"content":{"parts":[{"text":"A"}]}}]}',
      'data: {"candidates":[{"content":{"parts":[{"text":"B"}]},"finishReason":"STOP"}]}',
      "",
    ].join("\n");
    createProgressTracker("gemini-generative-language", (d) => gemDeltas.push(d))?.(gemBody);
    expect(gemDeltas).toEqual(["A", "B"]);
    expect(aggregateProviderStream("gemini-generative-language", gemBody).ok).toBe(true);

    const antDeltas: string[] = [];
    const antBody = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":5}}}',
      "",
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}',
      "",
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      "",
      'event: message_stop',
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    createProgressTracker("anthropic-messages", (d) => antDeltas.push(d))?.(antBody);
    expect(antDeltas).toEqual(["OK"]);
    expect(aggregateProviderStream("anthropic-messages", antBody).ok).toBe(true);
  });

  it("classifies single-line and multi-line bare JSON errors appended after HTTP 200 SSE as retryable", () => {
    const singleLine = [
      'data: {"choices":[{"delta":{"content":"partial"}}]}',
      "",
      '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"quota hit"}}',
    ].join("\n");
    const r1 = aggregateProviderStream("openai-chat-completions", singleLine);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error.code).toBe("E202_RATE_LIMITED");
      expect((r1.error.details as { kind?: string }).kind).toBe(UPSTREAM_OVERLOADED_KIND);
    }

    const multiLine = [
      'data: {"candidates":[{"content":{"parts":[{"text":"half"}]}}]}',
      "",
      "{",
      '  "error": {',
      '    "code": 503,',
      '    "status": "UNAVAILABLE",',
      '    "message": "backend overloaded"',
      "  }",
      "}",
    ].join("\n");
    const r2 = aggregateProviderStream("gemini-generative-language", multiLine);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.code).toBe("E204_PROVIDER_ERROR");
      expect((r2.error.details as { kind?: string }).kind).toBe(UPSTREAM_OVERLOADED_KIND);
    }

    const bareUnknown = [
      'data: {"choices":[{"delta":{"content":"half"}}]}',
      "",
      "plain gateway garbage",
    ].join("\n");
    const r3 = aggregateProviderStream("openai-chat-completions", bareUnknown);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error.code).toBe("E210_MODEL_OUTPUT_INVALID");
  });

  it("detects complete JSON body masquerading as SSE", () => {
    const jsonEnvelope = JSON.stringify({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
    expect(hasProviderStreamFraming({ "content-type": "text/event-stream" }, jsonEnvelope)).toBe(false);
  });

  it("streams end-to-end over real Node http server with live onProgress chunks", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"World"},"finish_reason":"stop"}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      }, 15);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const deltas: string[] = [];
      const resp = await requestNodeStream({
        protocol: "openai-chat-completions",
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        headers: { "Content-Type": "application/json" },
        body: "{}",
        timeoutMs: 5_000,
        onProgress: (d) => deltas.push(d),
      });
      expect(resp.status).toBe(200);
      expect(deltas).toEqual(["Hello ", "World"]);
      const agg = aggregateProviderStream("openai-chat-completions", resp.body);
      expect(agg.ok).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("renderer fetch requester streams chunks and rejects forbidden headers", async () => {
    const encoder = new TextEncoder();
    const fakeFetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"R1"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"R2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const requester = createRendererStreamRequester(fakeFetch as unknown as typeof window.fetch);
    const deltas: string[] = [];
    const resp = await requester({
      protocol: "openai-chat-completions",
      transport: "renderer-fetch",
      url: "https://api.example.com/v1/chat/completions",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      timeoutMs: 5_000,
      onProgress: (d) => deltas.push(d),
    });
    expect(resp.status).toBe(200);
    expect(deltas).toEqual(["R1", "R2"]);

    await expect(requester({
      url: "https://api.example.com/v1/chat/completions",
      headers: { Connection: "keep-alive" },
      body: "{}",
      timeoutMs: 5_000,
    })).rejects.toThrow();
  });
});

describe("LlmClient retries, embedding queue, probe & abort", () => {
  const chatRequest: ChatRequest = { providerId: "primary", model: "gpt-test", messages: [{ role: "user", content: "hi" }] };

  it("honors Retry-After over Node HTTP and stops when another wait would exhaust the deadline", async () => {
    let calls = 0;
    const server = http.createServer((_req, res) => {
      calls++;
      res.writeHead(429, { "Retry-After": "20" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const waits: number[] = [];
    let now = 0;
    const client = new LlmClient({
      getSettings: () => makeSettings({
        providers: { primary: makeProvider({ baseUrl: `http://127.0.0.1:${port}` }) },
        providerMaxAttempts: 3,
        providerTimeoutMs: 40_000,
      }),
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
        return true;
      },
    });
    try {
      const result = await client.chat(chatRequest);
      expect(waits).toEqual([20_000]);
      expect(calls).toBe(2);
      expect(result).toMatchObject({ error: { code: "E202_RATE_LIMITED", details: { providerAttempts: 2, retryAfterMs: 20_000 } } });
    } finally {
      client.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the request clock for JSON Retry-After and skips dispatch after a late wake-up", async () => {
    let now = Date.parse("2026-12-26T12:00:00Z");
    const sleep = vi.fn(async () => {
      now += 60_000;
      return true;
    });
    const requestJson = vi.fn(async () => ({
      status: 503, headers: { "rETRY-aFTER": "Sat, 26 Dec 2026 12:00:25 GMT" },
      text: '{"error":{"message":"overloaded"}}', json: {},
    }));
    const client = new LlmClient({
      getSettings: () => makeSettings({ enableStreamingKeepalive: false, providerMaxAttempts: 3, providerTimeoutMs: 60_000 }),
      requestJson, sleep, now: () => now,
    });
    const result = await client.chat(chatRequest);
    expect(sleep).toHaveBeenCalledWith(25_000, expect.anything());
    expect(requestJson).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ error: { code: "E204_PROVIDER_ERROR", details: { providerAttempts: 1 } } });
  });

  it("releases a pending retry timer when the client is disposed", async () => {
    vi.useFakeTimers();
    const client = new LlmClient({
      getSettings: () => makeSettings({ providerMaxAttempts: 3, providerTimeoutMs: 180_000 }),
      streamRequester: async () => ({ status: 429, headers: { "retry-after": "100" }, body: "" }),
    });
    try {
      const pending = client.chat(chatRequest);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      client.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(await pending).toMatchObject({ error: { code: "E310_INVALID_STATE" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps rate-limit metadata on a renderer response with no body", async () => {
    const client = new LlmClient({
      getSettings: () => makeSettings({ streamingTransport: "renderer-fetch" }),
      rendererRequester: createRendererStreamRequester(async () =>
        new Response(null, { status: 429, headers: { "retry-after": "30" } })),
    });
    const result = await client.chat(chatRequest);
    expect(result).toMatchObject({
      error: { code: "E202_RATE_LIMITED", details: { providerAttempts: 1, retryAfterMs: 30_000 } },
    });
  });

  it("retries bare-error SSE stream on node-http, discards partial text, and sanitizes apiKey", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const client = new LlmClient({
      getSettings: () => makeSettings({ providerMaxAttempts: 3, providerTimeoutMs: 60_000 }),
      sleep: async (ms) => { sleeps.push(ms); return true; },
      streamRequester: async (req) => {
        calls += 1;
        if (calls === 1) {
          req.onProgress?.("partial-should-discard");
          return {
            status: 200,
            headers: { "content-type": "text/event-stream" },
            body: 'data: {"choices":[{"delta":{"content":"partial-should-discard"}}]}\n\n{"error":{"code":503,"status":"UNAVAILABLE","message":"overloaded with sk-test-secret-123456"}}\n',
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: 'data: {"choices":[{"delta":{"content":"final"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      },
    });
    const res = await client.chat({
      providerId: "primary",
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([5_000]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.content).toBe("final");
  });

  it("never auto-retries plain 503 or renderer-fetch streaming", async () => {
    let nodeCalls = 0;
    const nodeClient = new LlmClient({
      getSettings: () => makeSettings({ providerMaxAttempts: 3 }),
      sleep: async () => true,
      streamRequester: async () => {
        nodeCalls += 1;
        return { status: 503, headers: {}, body: "plain gateway 503" };
      },
    });
    const nodeRes = await nodeClient.chat({ providerId: "primary", model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    expect(nodeCalls).toBe(1);
    expect(nodeRes.ok).toBe(false);
    if (!nodeRes.ok) expect(nodeRes.error.code).toBe("E206_PROVIDER_REQUEST_UNCERTAIN");

    let rendererCalls = 0;
    const rendererClient = new LlmClient({
      getSettings: () => makeSettings({ streamingTransport: "renderer-fetch", providerMaxAttempts: 3 }),
      sleep: async () => true,
      rendererRequester: async () => {
        rendererCalls += 1;
        return { status: 429, headers: {}, body: '{"error":{"message":"rate limit sk-test-secret-123456"}}' };
      },
    });
    const rendererRes = await rendererClient.chat({ providerId: "primary", model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    expect(rendererCalls).toBe(1);
    expect(rendererRes.ok).toBe(false);
    if (!rendererRes.ok) {
      expect(rendererRes.error.code).toBe("E202_RATE_LIMITED");
      expect((rendererRes.error.details as { rawResponse?: string }).rawResponse).toBeUndefined();
    }
  });

  it("retries embedding 503 with 1s/2s backoff (max 2 retries) and serializes overlapping embed calls", async () => {
    const sleeps: number[] = [];
    const order: string[] = [];
    let attempt = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    const client = new LlmClient({
      getSettings: () => makeSettings(),
      sleep: async (ms) => { sleeps.push(ms); return true; },
      requestJson: async (params) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const body = JSON.parse(params.body as string) as { input: string };
        order.push(`start:${body.input}`);
        await new Promise((r) => setTimeout(r, body.input === "first" ? 20 : 5));
        order.push(`end:${body.input}`);
        inFlight -= 1;

        if (body.input === "first") {
          attempt += 1;
          if (attempt <= 2) return { status: 503, text: "transient", json: {} };
        }
        return { status: 200, text: "", json: { data: [{ embedding: [0.1, 0.2] }], usage: { total_tokens: 3 } } };
      },
    });

    const [r1, r2] = await Promise.all([
      client.embed({ providerId: "primary", model: "model-embed", input: "first" }),
      client.embed({ providerId: "primary", model: "model-embed", input: "second" }),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(sleeps).toEqual([EMBEDDING_RETRY_BASE_DELAY_MS, EMBEDDING_RETRY_BASE_DELAY_MS * 2]);
    expect(maxInFlight).toBe(1);
    expect(order.indexOf("end:first")).toBeLessThan(order.indexOf("start:second"));
  });

  it("probe checks chat and embedding dimensions", async () => {
    const client = new LlmClient({
      getSettings: () => makeSettings(),
      requestJson: async (params) => {
        if ((params.url ?? "").includes("/embeddings")) {
          return { status: 200, text: "", json: { data: [{ embedding: new Array(1536).fill(0.1) }] } };
        }
        return { status: 200, text: "", json: { choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] } };
      },
    });
    const probe = await client.probe(makeProvider());
    expect(probe.chat).toBe(true);
    expect(probe.embedding).toBe(true);
    expect(probe.embeddingProbe).toEqual({ model: "model-embed", requestedDimensions: 1536, actualDimensions: 1536 });
  });

  it("handles abort before dispatch and dispose()", async () => {
    const ac = new AbortController();
    ac.abort("user-cancelled");
    const client = new LlmClient({
      getSettings: () => makeSettings(),
      streamRequester: vi.fn(async () => ({ status: 200, headers: {}, body: "" })),
    });
    const aborted = await client.chat({
      providerId: "primary",
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      signal: ac.signal,
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe("E207_PROVIDER_ABORTED");

    client.dispose();
    const afterDispose = await client.chat({
      providerId: "primary",
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(afterDispose.ok).toBe(false);
    if (!afterDispose.ok) expect(afterDispose.error.code).toBe("E310_INVALID_STATE");
  });
});
