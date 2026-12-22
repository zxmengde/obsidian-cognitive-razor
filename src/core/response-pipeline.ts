import { err, ok } from "../types";
import type {
  ChatResponse,
  Result,
  ValidationResult,
} from "../types";
import type { Validator } from "../data/validator";
import { validateChatFinishReason } from "./provider-response-parsers";
import { repairLatexInJsonValue } from "./latex-repair";
import { cleanModelText } from "./prompt-hygiene";
import { mapJsonStrings } from "../utils/json-strings";

export interface ResponseValidationRequest {
  taskId: string;
  rawOutput: string;
  schema: object;
}

/** 结构化输出进入业务前的统一净化：先处理提示词标签，再修复 LaTeX。 */
export function normalizeModelJson<T>(value: T): T {
  return repairLatexInJsonValue(mapJsonStrings(value, cleanModelText)).value;
}

/** Single owner for finish-reason and local schema validation. */
export class ResponsePipeline {
  constructor(private readonly validator: Pick<Validator, "validate">) {}

  checkFinishReason<T = Record<string, unknown>>(
    taskId: string,
    response: ChatResponse,
  ): Result<T> | null {
    const validation = validateChatFinishReason(response.finishReason, { taskId });
    return validation.ok ? null : validation as Result<T>;
  }

  async validate<T = Record<string, unknown>>(
    request: ResponseValidationRequest,
  ): Promise<Result<T>> {
    const initial = await this.validator.validate(request.rawOutput, request.schema);
    if (initial.valid) return ok(normalizeModelJson(initial.data as T));
    return this.validationError<T>(request.taskId, initial);
  }

  private validationError<T>(taskId: string, result: Extract<ValidationResult, { valid: false }>): Result<T> {
    const firstError = result.errors[0] ?? {
      code: "E211_MODEL_SCHEMA_VIOLATION",
      message: "模型输出不符合 Schema",
    };
    return err(firstError.code, firstError.message, {
      taskId,
      validationErrors: result.errors,
    });
  }
}
