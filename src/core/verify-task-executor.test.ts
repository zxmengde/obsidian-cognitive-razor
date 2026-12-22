import { PROMPT_VERSION } from "./task-execution-support";
import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { ok } from "../types";
import type { ChatRequest, ILogger, TaskRecord } from "../types";
import type { ModelGateway } from "./model-gateway";
import { PromptManager } from "./prompt-manager";
import type { FileStorage } from "../data/file-storage";
import { OPENAI_RESPONSES_ADAPTER } from "./openai-responses-adapter";
import { ResponsePipeline } from "./response-pipeline";
import { Validator } from "../data/validator";
import { VerifyTaskExecutor } from "./verify-task-executor";

describe("VerifyTaskExecutor", () => {
  it.each([
    { promptCaching: false, promptCacheMode: "implicit" as const },
    { promptCaching: true, promptCacheMode: "implicit" as const },
    { promptCaching: true, promptCacheMode: "explicit" as const },
  ])("uses Markdown audit instructions after JSON writing with $promptCaching caching in $promptCacheMode mode", async ({ promptCaching, promptCacheMode }) => {
    const chat = vi.fn(async (_request: ChatRequest) => ok({ content: "## 认识论审计报告:\n总体评估: 通过", finishReason: "stop" }));
    const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} };
    const promptManager = new PromptManager({ read: async (path: string) => ok(await readFile(path, "utf8")) } as FileStorage, logger);
    expect((await promptManager.preloadAllTemplates()).ok).toBe(true);
    const executor = new VerifyTaskExecutor({
      providerManager: { chat } as unknown as ModelGateway,
      promptManager,
      responsePipeline: new ResponsePipeline(new Validator()), logger,
    });
    const history = [{ role: "user" as const, content: "生成写作阶段 JSON" }, { role: "assistant" as const, content: '{"summary":"已有正文"}' }];
    const task: TaskRecord<"verify"> = {
      id: "verify-after-write", nodeId: "note", stageId: "verify", state: "running", createdAt: 0, updatedAt: 0, attempt: 1,
      payload: { filePath: "note.md", currentContent: "已有正文", noteType: "entity", conversation: {
        providerId: "provider", model: "model", apiFormat: "openai-responses", endpoint: "openai-responses|https://relay.test/v1", promptVersion: PROMPT_VERSION,
        previousResponseId: "resp_write", responseContinuationEnabled: true, promptCachingEnabled: promptCaching, promptCacheMode,
        systemPrompt: "写作规则：<output_schema>。", history,
      } },
    };
    const result = await executor.execute(task, new AbortController().signal, {
      attemptReason: "initial", modelSnapshot: {
        providerId: "provider", model: "model",
        providerSnapshot: { apiKey: "", apiFormat: "openai-responses", baseUrl: "https://relay.test/v1", embeddingApiFormat: "disabled", defaultChatModel: "model", defaultEmbedModel: "", enabled: true },
        capabilities: { temperature: false, topP: false, reasoning: false, nativeWebSearch: true, promptCaching, promptCacheMode, responseContinuation: true },
      },
    });

    expect(result.ok).toBe(true);
    expect(chat).toHaveBeenCalledOnce();
    const request = chat.mock.calls[0][0];
    expect(request.messages[0].role).toBe("system");
    expect(request.messages[0].content).toContain("输出 Markdown 问题列表");
    expect(request.messages[0].content).not.toContain("<output_schema>");
    // 所有协议统一对齐 Gemini：Verify 独立核查，不附带 Write 历史与 previous_response_id。
    expect(request.messages).toHaveLength(2);
    expect(request.response_format).toBeUndefined();
    expect(request.previousResponseId).toBeUndefined();
    if (promptCaching) expect(request.promptCacheKey).toBeTruthy();
    else expect(request.promptCacheKey).toBeUndefined();
    expect(request.webSearch).toEqual({ purpose: "verify" });
    const body = OPENAI_RESPONSES_ADAPTER.buildRequestBody(request, request.webSearch);
    const effectiveInstructions = promptCacheMode === "explicit"
      ? (body.input as Array<{ role: string; content: Array<{ text: string }> }>).find((message) => message.role === "developer")?.content[0]?.text
      : body.instructions;
    expect(effectiveInstructions).toContain("输出 Markdown 问题列表");
    expect(effectiveInstructions).toContain("行内用 $");
    expect(effectiveInstructions).toContain("独立用各独占一行的 $$");
    expect(effectiveInstructions).toContain("禁用 `\\(`、`\\)`、`\\[`、`\\]`");
    expect(effectiveInstructions).not.toContain("<output_schema>");
    expect(body.text).toBeUndefined();
    expect(body.previous_response_id).toBeUndefined();
  });

  it("supplies real snapshot metadata through a user-customized Verify template without rewriting it", async () => {
    const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} };
    const custom = '<system_instructions>CUSTOM_VERIFY_POLICY<output_format>自定义输出</output_format></system_instructions>\n<context_slots>{{CTX_META}}\n{{CTX_CURRENT}}</context_slots>\n<task_instruction>保留我的审计规则</task_instruction>';
    const promptManager = new PromptManager({ read: async (path: string) => ok(path.endsWith('/operations/verify.md') ? custom : await readFile(path, 'utf8')) } as FileStorage, logger);
    expect((await promptManager.preloadAllTemplates()).ok).toBe(true);
    const chat = vi.fn(async (_request: ChatRequest) => ok({ content: '## 我的自定义报告\n正文', finishReason: 'stop' }));
    const executor = new VerifyTaskExecutor({ providerManager: { chat } as unknown as ModelGateway, promptManager, responsePipeline: new ResponsePipeline(new Validator()), logger });
    const currentContent = '---\nname: Actual name\ncruid: synthetic\ntype: mechanism\n---\n# Different fixture heading\nBody unchanged.';
    const task: TaskRecord<'verify'> = { id: 'verify-custom', nodeId: 'synthetic', stageId: 'verify', state: 'running', createdAt: 0, updatedAt: 0, attempt: 1, payload: { filePath: 'Fixture.md', noteType: 'mechanism', currentContent } };
    const result = await executor.execute(task, new AbortController().signal, { attemptReason: 'initial', modelSnapshot: { providerId: 'provider', model: 'model', capabilities: { temperature: false, topP: false, reasoning: false, nativeWebSearch: false, promptCaching: false, responseContinuation: false } } });
    expect(result).toMatchObject({ ok: true, value: { reportText: '## 我的自定义报告\n正文' } });
    const request = chat.mock.calls[0][0];
    expect(request.messages[0].content).toContain('CUSTOM_VERIFY_POLICY');
    const user = request.messages.at(-1)!.content;
    expect(user).toContain('"name": "Actual name"');
    expect(user).not.toContain('standard_name_cn');
    expect(user).toContain(currentContent);
    expect(user).toContain('保留我的审计规则');
    expect(task.payload.currentContent).toBe(currentContent);
    expect(chat).toHaveBeenCalledOnce();
  });

  it("removes leaked prompt tags only after citations are positioned", async () => {
    const executor = new VerifyTaskExecutor({
      providerManager: { chat: async () => ok({ content: "<content_to_verify>结论成立。</content_to_verify>", citations: [
        { url: "https://example.test/source", title: "来源", startIndex: 19, endIndex: 23 },
      ] }) } as unknown as ModelGateway,
      promptManager: { build: () => "<system_instructions>核查</system_instructions>\n核查内容" } as unknown as PromptManager,
      responsePipeline: new ResponsePipeline(new Validator()),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const result = await executor.execute({
      id: "verify", nodeId: "note", stageId: "verify", state: "running", createdAt: 0, updatedAt: 0, attempt: 1,
      payload: { filePath: "note.md", currentContent: "笔记正文", noteType: "entity" },
    }, new AbortController().signal, { attemptReason: "initial", modelSnapshot: { providerId: "provider", model: "model", capabilities: {
      temperature: false, topP: false, reasoning: false, nativeWebSearch: false, promptCaching: false, responseContinuation: false,
    } } });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.reportText).toMatch(/^结论成立.*https:\/\/example\.test\/source.*。$/);
  });

  it("preserves citation positions when trimming report whitespace", async () => {
    const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} };
    const executor = new VerifyTaskExecutor({
      providerManager: { chat: async () => ok({ content: "\n\n结论成立。后续说明。\n", citations: [
        { url: "https://example.test/source", title: "来源", startIndex: 2, endIndex: 6 },
      ] }) } as unknown as ModelGateway,
      promptManager: { build: () => "<system_instructions>核查</system_instructions>\n核查内容" } as unknown as PromptManager,
      responsePipeline: new ResponsePipeline(new Validator()),
      logger,
    });
    const task: TaskRecord<"verify"> = {
      id: "verify", nodeId: "note", stageId: "verify", state: "running", createdAt: 0, updatedAt: 0, attempt: 1,
      payload: { filePath: "note.md", currentContent: "笔记正文", noteType: "entity" },
    };
    expect(await executor.execute(task, new AbortController().signal, {
      attemptReason: "initial", modelSnapshot: { providerId: "provider", model: "model", capabilities: {
        temperature: false, topP: false, reasoning: false,
        nativeWebSearch: false, promptCaching: false, responseContinuation: false,
      } },
    })).toMatchObject({ ok: true, value: { reportText: "结论成立 [来源](https://example.test/source)。后续说明。" } });
  });

  it("preserves Write source package without Write history and silently repairs LaTeX delimiters", async () => {
    const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} };
    const chat = vi.fn(async (_request: ChatRequest) => ok({
      content: "公式 \\( E = mc^2 \\) 成立。\n\\[ S_{21} = \\frac{a}{b} \\]",
      finishReason: "stop",
    }));
    const executor = new VerifyTaskExecutor({
      providerManager: { chat } as unknown as ModelGateway,
      promptManager: {
        build: () => "<system_instructions>核查</system_instructions>\n<context_slots>正文</context_slots>\n<task_instruction>审查</task_instruction>",
      } as unknown as PromptManager,
      responsePipeline: new ResponsePipeline(new Validator()),
      logger,
    });
    const task: TaskRecord<"verify"> = {
      id: "verify-sources", nodeId: "note", stageId: "verify", state: "running", createdAt: 0, updatedAt: 0, attempt: 1,
      payload: {
        filePath: "note.md", currentContent: "笔记正文", noteType: "entity",
        conversation: {
          providerId: "p", model: "claude-sonnet-4-5", apiFormat: "anthropic-messages", endpoint: "anthropic-messages|https://api.anthropic.com/v1",
          promptVersion: PROMPT_VERSION, responseContinuationEnabled: false, promptCachingEnabled: true,
          history: [{ role: "user", content: "WRITE_TURN" }, { role: "assistant", content: "{\"definition\":\"DRAFT\"}" }],
          sources: { items: [{ url: "https://evidence.example/paper", title: "原始论文" }] },
        },
      },
    };
    const result = await executor.execute(task, new AbortController().signal, {
      attemptReason: "initial",
      modelSnapshot: {
        providerId: "p", model: "claude-sonnet-4-5",
        providerSnapshot: { apiKey: "k", apiFormat: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", embeddingApiFormat: "disabled", defaultChatModel: "claude-sonnet-4-5", defaultEmbedModel: "", enabled: true },
        capabilities: { temperature: false, topP: false, reasoning: false, nativeWebSearch: false, promptCaching: true, responseContinuation: false },
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.reportText).toBe("公式 $E = mc^2$ 成立。\n$$\nS_{21} = \\frac{a}{b}\n$$");
    }
    const sent = chat.mock.calls[0][0];
    expect(sent.messages).toHaveLength(2);
    expect(sent.messages[1].content).toContain("https://evidence.example/paper");
    expect(sent.messages[1].content).not.toContain("WRITE_TURN");
  });
});
