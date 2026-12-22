/**
 * 核查问题精准补丁修复服务（方案 1：局部 Diff 审阅 + 一键应用）。
 *
 * 直接复用当前生效的 write 模型（关闭联网搜索与响应续传，仅按核查报告中的
 * 证据输出严格 JSON Schema 的原子替换补丁），写回前严格校验文件全文快照，
 * 绝不覆盖并发编辑。
 */

import { TFile, type App } from "obsidian";
import { err, ok, toErr, type ILogger, type Result } from "../types";
import type { SettingsStore } from "../data/settings-store";
import type { PromptManager } from "./prompt-manager";
import type { ModelGateway } from "./model-gateway";
import type { ResponsePipeline } from "./response-pipeline";
import type { SchemaRegistry } from "./schema-registry";
import { VERIFY_FIX_PROMPT_TEMPLATE_KEY } from "./prompt-catalog";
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

export interface VerifyFixPlan {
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

  async generateFixPlan(filePath: string, signal?: AbortSignal): Promise<Result<VerifyFixPlan>> {
    const startTime = Date.now();
    try {
      const abstractFile = this.deps.app.vault.getAbstractFileByPath(filePath);
      if (!(abstractFile instanceof TFile)) {
        return err("E301_FILE_NOT_FOUND", `找不到笔记文件: ${filePath}`);
      }

      const snapshot = await this.deps.app.vault.read(abstractFile);
      const report = readVerificationReport(snapshot);
      if (!report) {
        return err("E101_INVALID_INPUT", "当前笔记没有可处理的事实核查报告");
      }

      const unresolved = report.issues.filter((issue) => !issue.resolved);
      if (unresolved.length === 0) {
        return err("E101_INVALID_INPUT", "当前没有未处理的核查问题");
      }

      if (!this.deps.promptManager.hasTemplate(VERIFY_FIX_PROMPT_TEMPLATE_KEY)) {
        return err("E405_TEMPLATE_INVALID", "核查修复提示词模板未加载");
      }

      const settings = this.deps.settingsStore.getSettings();
      const baseSnapshot = resolveTaskModelSnapshot(settings, "write");
      const provider = baseSnapshot.providerSnapshot;
      if (!provider || !provider.enabled || provider.apiFormat === "disabled" || !baseSnapshot.model) {
        return err("E401_PROVIDER_NOT_CONFIGURED", "请先在设置中为撰写任务配置可用的服务与模型");
      }

      // 核查证据已在报告中，修复阶段显式关闭联网与续传，仅做精准局部修稿。
      const fixSnapshot = {
        ...baseSnapshot,
        capabilities: {
          ...baseSnapshot.capabilities,
          nativeWebSearch: false,
          responseContinuation: false,
        },
      };

      const { editableBody } = extractEditableBody(snapshot);
      if (!editableBody.trim()) {
        return err("E101_INVALID_INPUT", "当前笔记正文为空，无法生成修复补丁");
      }

      const formattedIssues = unresolved
        .map((issue, index) => `[${index + 1}] ${issue.text}`)
        .join("\n\n");

      const prompt = this.deps.promptManager.buildVerifyFix({
        CTX_BODY: editableBody,
        CTX_ISSUES: formattedIssues,
      });
      const schema = this.deps.schemaRegistry.getVerifyFixSchema();
      const request = buildTaskChatRequest("write", prompt, fixSnapshot, schema, "verify-fix", "initial");

      const chatResult = await this.deps.providerManager.chat(request, signal);
      if (!chatResult.ok) return chatResult;

      const finishError = this.deps.responsePipeline.checkFinishReason("verify-fix", chatResult.value);
      if (finishError && !finishError.ok) return finishError;

      const validated = await this.deps.responsePipeline.validate<{ patches: RawVerifyFixPatch[] }>({
        taskId: "verify-fix",
        rawOutput: chatResult.value.content,
        schema,
      });
      if (!validated.ok) return validated;

      const patches = validateAndAnchorPatches(snapshot, unresolved, validated.value.patches);
      const elapsedMs = Date.now() - startTime;
      this.deps.logger.info("VerifyFixService", "核查修复补丁生成完成", {
        filePath,
        issueCount: unresolved.length,
        patchCount: patches.length,
        readyCount: patches.filter((p) => p.status === "ready").length,
        elapsedMs,
      });

      return ok({
        filePath,
        snapshot,
        issues: unresolved,
        patches,
        providerId: fixSnapshot.providerId,
        model: fixSnapshot.model,
        elapsedMs,
      });
    } catch (error) {
      this.deps.logger.error("VerifyFixService", "生成核查修复补丁失败", error as Error, { filePath });
      return toErr(error, "E500_INTERNAL_ERROR", "生成核查修复补丁失败");
    }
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
        return err("E320_TASK_CONFLICT", "笔记在生成补丁后已被修改，请重新生成修复补丁");
      }

      if (outcome.appliedCount > 0) {
        this.deps.onAfterBodyModified?.(plan.filePath);
      }

      this.deps.logger.info("VerifyFixService", "核查修复补丁已应用", {
        filePath: plan.filePath,
        appliedCount: outcome.appliedCount,
        resolvedCount: outcome.resolvedIssueLines.length,
      });

      return ok({
        appliedCount: outcome.appliedCount,
        resolvedCount: outcome.resolvedIssueLines.length,
      });
    } catch (error) {
      this.deps.logger.error("VerifyFixService", "应用核查修复补丁失败", error as Error, { filePath: plan.filePath });
      return toErr(error, "E500_INTERNAL_ERROR", "应用核查修复补丁失败");
    }
  }
}
