import { describe, expect, it } from "vitest";
import { OPENAI_CHAT_COMPLETIONS_ADAPTER } from "./openai-chat-adapter";

describe("OpenAI Chat Completions adapter", () => {
  it("owns the protocol endpoint and request mapping", () => {
    const body = OPENAI_CHAT_COMPLETIONS_ADAPTER.buildRequestBody({
      providerId: "provider-1",
      model: "model",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.2,
      topP: 0.8,
      maxTokens: 200,
      reasoning_effort: "none",
      response_format: { type: "json_schema", json_schema: { name: "test", schema: { type: "object" }, strict: true } },
    });

    expect(OPENAI_CHAT_COMPLETIONS_ADAPTER).toMatchObject({
      apiFormat: "openai-chat-completions",
      requestPath: "chat/completions",
      streamProtocol: "openai-chat-completions",
      authScheme: "bearer",
    });
    expect(body).toEqual({
      model: "model",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.2,
      top_p: 0.8,
      max_tokens: 200,
      reasoning_effort: "none",
      response_format: { type: "json_schema", json_schema: { name: "test", schema: { type: "object" }, strict: true } },
    });
  });

  it("omits sampling parameters when reasoning is active", () => {
    const body = OPENAI_CHAT_COMPLETIONS_ADAPTER.buildRequestBody({
      providerId: "provider-1",
      model: "reasoning-model",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.2,
      topP: 0.8,
      reasoning_effort: "high",
    });

    expect(body).toEqual({
      model: "reasoning-model",
      messages: [{ role: "user", content: "hello" }],
      reasoning_effort: "high",
    });
  });

  it.each([["standard", "default"], ["flex", "flex"], ["priority", "priority"]] as const)("sends the %s tier under OpenAI's name %s", (serviceTier, wire) => {
    const body = OPENAI_CHAT_COMPLETIONS_ADAPTER.buildRequestBody({
      providerId: "provider-1", model: "model", messages: [{ role: "user", content: "hello" }], serviceTier,
    });
    expect(body.service_tier).toBe(wire);
  });

  it("delegates response shape validation to the protocol parser", () => {
    expect(OPENAI_CHAT_COMPLETIONS_ADAPTER.parseResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    })).toEqual({ ok: true, value: { content: "ok", finishReason: "stop" } });
  });
});


it("omits unsupported sampling for exact 6.1 default reasoning without injecting an effort", () => {
  const body = OPENAI_CHAT_COMPLETIONS_ADAPTER.buildRequestBody({ providerId: "p", model: "gpt-6.1-sol", messages: [{ role: "user", content: "x" }], temperature: 0.2, topP: 0.9 });
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("top_p");
  expect(body).not.toHaveProperty("reasoning_effort");
});
