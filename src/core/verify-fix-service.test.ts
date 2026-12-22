import { readFile } from "node:fs/promises";
import { TFile, type App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, SettingsStore } from "../data/settings-store";
import { Validator } from "../data/validator";
import { ok, type ChatRequest, type ILogger, type PluginSettings } from "../types";
import type { FileStorage } from "../data/file-storage";
import type { ModelGateway } from "./model-gateway";
import { PromptManager } from "./prompt-manager";
import { ResponsePipeline } from "./response-pipeline";
import { schemaRegistry } from "./schema-registry";
import { VERIFY_END, VERIFY_START } from "./verification-report";
import { readVerificationReport } from "./verification-issues";
import { VerifyFixService } from "./verify-fix-service";

const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} };

const NOTE_WITH_ISSUES = [
  "---",
  'cruid: "node-1"',
  "type: domain",
  'name: "物理学 (Physics)"',
  "status: evergreen",
  "---",
  "",
  "# 物理学 (Physics)",
  "",
  "## 历史发展",
  "不对易的可观测量不能同时具有任意精确的确定值。",
  "",
  VERIFY_START,
  "## 事实核查报告",
  "",
  "### 需要修改或核实的问题",
  "",
  "1. [x] **已处理旧问题**",
  "2. **表述过强：不对易可观测量**",
  "   - 原文位置：历史发展",
  "   - 最小修正：改为一般不能同时具有精确确定值。",
  "",
  "> 核查时间: 2026-12-22 05:59:14",
  VERIFY_END,
].join("\n");

async function createService(initialContent: string, chatImpl: (req: ChatRequest) => ReturnType<ModelGateway["chat"]>) {
  let content = initialContent;
  const file = Object.assign(new TFile(), { path: "C-知识库/1-领域/物理学 (Physics).md" });
  const app = {
    vault: {
      getAbstractFileByPath: vi.fn((path: string) => (path === file.path ? file : null)),
      read: vi.fn(async () => content),
      process: vi.fn(async (_f: TFile, fn: (data: string) => string) => {
        content = fn(content);
        return content;
      }),
    },
  } as unknown as App;

  const rawSettings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
  rawSettings.defaultProviderId = "writer";
  rawSettings.providers.writer = {
    apiKey: "test-key",
    baseUrl: "https://example.test",
    apiFormat: "anthropic-messages",
    embeddingApiFormat: "disabled",
    defaultChatModel: "claude-opus-5-6",
    defaultEmbedModel: "",
    enabled: true,
    capabilities: {
      temperature: false,
      topP: false,
      reasoning: true,
      nativeWebSearch: true,
      promptCaching: true,
      responseContinuation: true,
    },
    parameters: { reasoning_effort: "high", maxTokens: 32768 },
  };
  const settingsStore = new SettingsStore({ loadData: async () => rawSettings, saveData: async () => undefined } as never, logger);
  await settingsStore.loadSettings();

  const promptManager = new PromptManager(
    { read: async (path: string) => ok(await readFile(path, "utf8")) } as FileStorage,
    logger,
  );
  expect((await promptManager.preloadAllTemplates()).ok).toBe(true);

  const chat = vi.fn(chatImpl);
  const onAfterBodyModified = vi.fn();
  const service = new VerifyFixService({
    app,
    settingsStore,
    promptManager,
    providerManager: { chat } as unknown as ModelGateway,
    responsePipeline: new ResponsePipeline(new Validator()),
    schemaRegistry,
    logger,
    onAfterBodyModified,
  });

  return { service, file, chat, onAfterBodyModified, getContent: () => content, setContent: (next: string) => { content = next; } };
}

describe("VerifyFixService", () => {
  it("reuses the write model with webSearch disabled, sends only unresolved issues, and applies selected patches atomically", async () => {
    const f = await createService(NOTE_WITH_ISSUES, async () =>
      ok({
        content: JSON.stringify({
          patches: [
            {
              issueIndex: 1,
              action: "replace",
              target: "不对易的可观测量不能同时具有任意精确的确定值。",
              replacement: "不对易的可观测量一般不能同时具有任意精确的确定值。",
              reason: "补充一般性限定",
            },
          ],
        }),
        finishReason: "stop",
      }),
    );

    const planRes = await f.service.generateFixPlan(f.file.path);
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;

    const req = f.chat.mock.calls[0][0];
    expect(req.providerId).toBe("writer");
    expect(req.model).toBe("claude-opus-5-6");
    expect(req.webSearch).toBeUndefined();
    expect(req.capabilities?.nativeWebSearch).toBe(false);
    expect(req.capabilities?.responseContinuation).toBe(false);
    expect(req.response_format?.type).toBe("json_schema");
    expect(req.messages[1].content).toContain("表述过强：不对易可观测量");
    expect(req.messages[1].content).not.toContain("已处理旧问题");

    expect(planRes.value.patches).toHaveLength(1);
    expect(planRes.value.patches[0].status).toBe("ready");

    const applyRes = await f.service.applyFixPlan(planRes.value, [planRes.value.patches[0].id]);
    expect(applyRes).toEqual({ ok: true, value: { appliedCount: 1, resolvedCount: 1 } });
    expect(f.onAfterBodyModified).toHaveBeenCalledWith(f.file.path);
    expect(f.getContent()).toContain("不对易的可观测量一般不能同时具有任意精确的确定值。");
    const updatedReport = readVerificationReport(f.getContent())!;
    expect(updatedReport.issues.every((i) => i.resolved)).toBe(true);
  });

  it("rejects applying patches when the note changed after snapshot capture", async () => {
    const f = await createService(NOTE_WITH_ISSUES, async () =>
      ok({
        content: JSON.stringify({
          patches: [
            {
              issueIndex: 1,
              action: "replace",
              target: "不对易的可观测量不能同时具有任意精确的确定值。",
              replacement: "已修正。",
              reason: "修正",
            },
          ],
        }),
        finishReason: "stop",
      }),
    );

    const planRes = await f.service.generateFixPlan(f.file.path);
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;

    f.setContent(f.getContent() + "\n外部手工修改");
    const applyRes = await f.service.applyFixPlan(planRes.value, [planRes.value.patches[0].id]);
    expect(applyRes.ok).toBe(false);
    if (!applyRes.ok) expect(applyRes.error.code).toBe("E320_TASK_CONFLICT");
    expect(f.onAfterBodyModified).not.toHaveBeenCalled();
  });

  it("accepts empty target/replacement for manual_only and delete patches through Validator", async () => {
    const f = await createService(NOTE_WITH_ISSUES, async () =>
      ok({
        content: JSON.stringify({
          patches: [
            {
              issueIndex: 1,
              action: "manual_only",
              target: "",
              replacement: "",
              reason: "分类归属属于主观取舍，交由用户决定。",
            },
          ],
        }),
        finishReason: "stop",
      }),
    );

    const planRes = await f.service.generateFixPlan(f.file.path);
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    expect(planRes.value.patches).toHaveLength(1);
    expect(planRes.value.patches[0].status).toBe("manual_only");
  });

  it("generates and applies local revision patches from a freeform user instruction without touching verify report", async () => {
    const f = await createService(NOTE_WITH_ISSUES, async () =>
      ok({
        content: JSON.stringify({
          patches: [
            {
              issueIndex: 1,
              action: "replace",
              target: "不对易的可观测量不能同时具有任意精确的确定值。",
              replacement: "不对易的可观测量一般不能同时具有任意精确的确定值（受罗伯逊不确定性关系约束）。",
              reason: "按用户要求补充罗伯逊不确定性关系说明",
            },
          ],
        }),
        finishReason: "stop",
      }),
    );

    const planRes = await f.service.generateRevisionPlan(f.file.path, "补充罗伯逊不确定性关系说明");
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    expect(planRes.value.mode).toBe("revise");
    expect(planRes.value.issues).toEqual([]);
    expect(planRes.value.patches[0].status).toBe("ready");

    const applyRes = await f.service.applyFixPlan(planRes.value, [planRes.value.patches[0].id]);
    expect(applyRes).toEqual({ ok: true, value: { appliedCount: 1, resolvedCount: 0 } });
    expect(f.getContent()).toContain("受罗伯逊不确定性关系约束");
    // 修订模式绝不误勾核查报告里的未处理条目
    const report = readVerificationReport(f.getContent())!;
    expect(report.issues[1].resolved).toBe(false);
  });
});
