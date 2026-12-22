/**
 * 正文局部修改服务：按核查问题（verify-fix）或用户指令（revise）生成补丁，审阅后写回。
 *
 * 复用当前生效的 write 模型，关闭联网搜索与响应续传；写回前核对全文快照，
 * 不覆盖生成之后的编辑。
 */

import { TFile, type App } from "obsidian";
import { err, ok, toErr, type ILogger, type Result, type TaskModelSnapshot } from "../types";
import type { SettingsStore } from "../data/settings-store";
import type { PromptManager } from "./prompt-manager";
import type { ModelGateway } from "./model-gateway";
import type { ResponsePipeline } from "./response-pipeline";
import type { SchemaRegistry } from "./schema-registry";
import { REVISE_PROMPT_TEMPLATE_KEY, VERIFY_FIX_PROMPT_TEMPLATE_KEY } from "./prompt-catalog";
import { resolveTaskModelSnapshot } from "./task-model-resolver";
import { buildTaskChatRequest } from "./task-execution-support";
import { readVerificationReport, type VerificationIssue } from "./verification-issues";
import {
  applyVerifiedPatches,
  extractEditableBody,
  validateAndAnchorPatches,
  type RawVerifyFixPatch,
  type VerifyFixPatchItem,
} from "./verify-fix-patch";

export type VerifyFixPlanMode = "verify-fix" | "revise";

export interface VerifyFixPlan {
  mode: VerifyFixPlanMode;
  filePath: string;
  snapshot: string;
  issues: VerificationIssue[];
  patches: VerifyFixPatchItem[];
  providerId: string;
  model: string;
  elapsedMs: number;
}

export interface VerifyFixApplyResult {
  appliedCount: number;
  resolvedCount: number;
}

export interface VerifyFixServiceDeps {
  app: App;
  settingsStore: SettingsStore;
  promptManager: PromptManager;
  providerManager: ModelGateway;
  responsePipeline: ResponsePipeline;
  schemaRegistry: SchemaRegistry;
  logger: ILogger;
  onAfterBodyModified?: (filePath: string) => void;
}

export class VerifyFixService {
  constructor(private readonly deps: VerifyFixServiceDeps) {}

  /** 按核查报告中未处理的问题生成补丁。 */
  generateFixPlan(filePath: string, signal?: AbortSignal): Promise<Result<VerifyFixPlan>> {
    return this.generatePlan("verify-fix", VERIFY_FIX_PROMPT_TEMPLATE_KEY, filePath, signal, (snapshot, body) => {
      const report = readVerificationReport(snapshot);
      if (!report) return err("E101_INVALID_INPUT", "当前笔记没有可处理的事实核查报告");
      const issues = report.issues.filter((issue) => !issue.resolved);
      if (issues.length === 0) return err("E101_INVALID_INPUT", "当前没有未处理的核查问题");
      return ok({
        issues,
        prompt: this.deps.promptManager.buildVerifyFix({
          CTX_BODY: body,
          CTX_ISSUES: issues.map((issue, index) => `[${index + 1}] ${issue.text}`).join("\n\n"),
        }),
      });
    });
  }

  /** 按用户指令（可附参考摘录）生成补丁。 */
  generateRevisionPlan(filePath: string, instruction: string, signal?: AbortSignal): Promise<Result<VerifyFixPlan>> {
    const text = instruction.trim();
    return this.generatePlan("revise", REVISE_PROMPT_TEMPLATE_KEY, filePath, signal, (_snapshot, body) => {
      if (!text) return err("E101_INVALID_INPUT", "请输入需要修改或补充的内容说明");
      return ok({
        // 指令当作唯一一条问题，复用同一套锚定与遗漏提示；它不对应报告中的任何行。
        issues: [{ line: -1, title: text.split(/\r?\n/, 1)[0].slice(0, 60), text, resolved: false }],
        prompt: this.deps.promptManager.buildRevise({ CTX_BODY: body, CTX_INSTRUCTION: text }),
      });
    });
  }

  private async generatePlan(
    mode: VerifyFixPlanMode,
    templateKey: string,
    filePath: string,
    signal: AbortSignal | undefined,
    prepare: (snapshot: string, editableBody: string) => Result<{ issues: VerificationIssue[]; prompt: string }>,
  ): Promise<Result<VerifyFixPlan>> {
    const startTime = Date.now();
    try {
      const file = this.deps.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) return err("E301_FILE_NOT_FOUND", `找不到笔记文件: ${filePath}`);
      if (!this.deps.promptManager.hasTemplate(templateKey)) return err("E405_TEMPLATE_INVALID", "局部修改提示词模板未加载");

      const model = this.resolveModel();
      if (!model.ok) return model;

      const snapshot = await this.deps.app.vault.read(file);
      const { editableBody } = extractEditableBody(snapshot);
      if (!editableBody.trim()) return err("E101_INVALID_INPUT", "当前笔记正文为空，无法生成修改建议");
      const prepared = prepare(snapshot, editableBody);
      if (!prepared.ok) return prepared;
      const { issues, prompt } = prepared.value;

      const schema = this.deps.schemaRegistry.getVerifyFixSchema();
      const response = await this.deps.providerManager.chat(
        buildTaskChatRequest("write", prompt, model.value, schema, mode, "initial"),
        signal,
      );
      if (!response.ok) return response;
      const finishError = this.deps.responsePipeline.checkFinishReason<VerifyFixPlan>(mode, response.value);
      if (finishError) return finishError;
      const validated = await this.deps.responsePipeline.validate<{ patches: RawVerifyFixPatch[] }>({
        taskId: mode,
        rawOutput: response.value.content,
        schema,
      });
      if (!validated.ok) return validated;

      // 修订只有一条指令，模型填错序号时也不丢弃补丁。
      const raw = mode === "revise"
        ? validated.value.patches.map((patch) => ({ ...patch, issueIndex: 1 }))
        : validated.value.patches;
      const patches = validateAndAnchorPatches(snapshot, issues, raw);
      const elapsedMs = Date.now() - startTime;
      this.deps.logger.info("VerifyFixService", "局部修改补丁生成完成", {
        filePath,
        mode,
        patchCount: patches.length,
        readyCount: patches.filter((patch) => patch.status === "ready").length,
        elapsedMs,
      });
      return ok({
        mode,
        filePath,
        snapshot,
        // 修订不对应报告条目，写回时不得标记 [x]。
        issues: mode === "revise" ? [] : issues,
        patches,
        providerId: model.value.providerId,
        model: model.value.model,
        elapsedMs,
      });
    } catch (error) {
      this.deps.logger.error("VerifyFixService", "生成局部修改补丁失败", error as Error, { filePath, mode });
      return toErr(error, "E500_INTERNAL_ERROR", "生成局部修改补丁失败");
    }
  }

  private resolveModel(): Result<TaskModelSnapshot> {
    const snapshot = resolveTaskModelSnapshot(this.deps.settingsStore.getSettings(), "write");
    const provider = snapshot.providerSnapshot;
    if (!provider?.enabled || provider.apiFormat === "disabled" || !snapshot.model) {
      return err("E401_PROVIDER_NOT_CONFIGURED", "请先在设置中为撰写任务配置可用的服务与模型");
    }
    return ok({
      ...snapshot,
      capabilities: { ...snapshot.capabilities, nativeWebSearch: false, responseContinuation: false },
    });
  }

  async applyFixPlan(plan: VerifyFixPlan, selectedPatchIds: string[]): Promise<Result<VerifyFixApplyResult>> {
    try {
      const abstractFile = this.deps.app.vault.getAbstractFileByPath(plan.filePath);
      if (!(abstractFile instanceof TFile)) {
        return err("E301_FILE_NOT_FOUND", `找不到笔记文件: ${plan.filePath}`);
      }

      let outcome: ReturnType<typeof applyVerifiedPatches> = {
        ok: true,
        content: plan.snapshot,
        appliedCount: 0,
        resolvedIssueLines: [],
      };

      await this.deps.app.vault.process(abstractFile, (current) => {
        outcome = applyVerifiedPatches(current, plan.snapshot, plan.patches, selectedPatchIds, plan.issues);
        return outcome.ok ? outcome.content : current;
      });

      if (!outcome.ok) {
        return err("E320_TASK_CONFLICT", "生成建议后笔记已被修改，请重新生成");
      }

      if (outcome.appliedCount > 0) {
        this.deps.onAfterBodyModified?.(plan.filePath);
      }

      this.deps.logger.info("VerifyFixService", "局部修改补丁已应用", {
        filePath: plan.filePath,
        appliedCount: outcome.appliedCount,
        resolvedCount: outcome.resolvedIssueLines.length,
      });

      return ok({
        appliedCount: outcome.appliedCount,
        resolvedCount: outcome.resolvedIssueLines.length,
      });
    } catch (error) {
      this.deps.logger.error("VerifyFixService", "应用局部修改补丁失败", error as Error, { filePath: plan.filePath });
      return toErr(error, "E500_INTERNAL_ERROR", "应用局部修改补丁失败");
    }
  }
}
