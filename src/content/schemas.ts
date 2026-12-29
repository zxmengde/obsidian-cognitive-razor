/**
 * 零依赖 JSON Schema 生成与手写运行时校验器（替代 ajv）。
 *
 * 所有 Schema 满足 strict `json_schema` 约束（递归 `additionalProperties: false` 且全量 required）。
 */

import { getWriteStages } from "../shared/stages";
import { CR_TYPES } from "../shared/types";
import type {
  CRType,
  ChatResponseFormat,
  DefineCandidate,
  DefinePreview,
  Result,
  VerifyFixPatch,
  WriteTaskStageId,
} from "../shared/types";
import { err, ok, sanitizeStructuredValue } from "../shared/utils";
import { sanitizeExtendedValue } from "./prompts";
import { repairLatexInJsonValue } from "./renderer";

export interface JsonSchemaNode {
  type?: string;
  description?: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  required?: readonly string[];
  additionalProperties?: boolean;
  anyOf?: readonly JsonSchemaNode[];
}

export interface MergeDraftOutput {
  body: string;
  name: string;
  aliases: string[];
  tags: string[];
  parents: string[];
  sourceUids: string[];
  conflicts: string[];
}

function makeStrictNode(node: JsonSchemaNode): JsonSchemaNode {
  const out: JsonSchemaNode = { ...node };
  if (typeof out.description === "string") {
    out.description = out.description.replace(/\.\.\./g, "等");
  }
  if (out.anyOf) {
    out.anyOf = out.anyOf.map(makeStrictNode);
  }
  if (out.type === "object" && out.properties) {
    const strictProps: Record<string, JsonSchemaNode> = {};
    for (const [k, v] of Object.entries(out.properties)) {
      strictProps[k] = makeStrictNode(v);
    }
    out.properties = strictProps;
    out.required = out.required ? [...out.required] : Object.keys(strictProps);
    out.additionalProperties = false;
  }
  if (out.type === "array" && out.items) {
    out.items = makeStrictNode(out.items);
  }
  return out;
}

function wrapFormat(name: string, schema: JsonSchemaNode, description?: string): ChatResponseFormat {
  const strict = makeStrictNode(schema);
  return {
    type: "json_schema",
    json_schema: {
      name,
      ...(description ? { description } : {}),
      schema: strict as Record<string, unknown>,
      strict: true,
    },
  };
}

const BILINGUAL_NAME_DESC = "概念标准名；有通行英文名时统一写作「中文名 (English Name)」，确无可靠通行英文名时仅写中文。";

function classifiedNamedItem(description: string): JsonSchemaNode {
  const base = {
    name: { type: "string", description: BILINGUAL_NAME_DESC },
    description: { type: "string", description },
  };
  return {
    anyOf: [
      { type: "object", required: ["name", "description"], properties: base },
      {
        type: "object",
        required: ["classification_basis", "name", "description"],
        properties: {
          classification_basis: { type: "string", description: "简短分类维度名或正式分类体系名。" },
          ...base,
        },
      },
    ],
  };
}

const STRING_ARRAY: JsonSchemaNode = { type: "array", items: { type: "string" } };

const THEORY_STATUSES = ["mainstream", "marginal", "unclear", "contested", "falsified"] as const;
const PROPERTY_TYPES = ["intrinsic", "extrinsic"] as const;
const MODULATION_EFFECTS = ["promotes", "inhibits", "regulates"] as const;

const WRITE_FIELD_SCHEMAS: Readonly<Record<CRType, Readonly<Record<string, JsonSchemaNode>>>> = {
  domain: {
    definition: { type: "string", description: "研究对象与领域范围。" },
    core_questions: { type: "string", description: "核心研究问题与认知目标。" },
    methodology: { type: "string", description: "研究方法及其适用条件。" },
    boundaries: { ...STRING_ARRAY, description: "领域适用边界。" },
    historical_genesis: { type: "string", description: "历史形成与关键转折。" },
    holistic_understanding: { type: "string", description: "对当前对象的综合理解。" },
    sub_domains: { type: "array", description: "直属研究分支。", items: classifiedNamedItem("研究内容与范围。") },
    issues: {
      type: "array",
      description: "直接相关的独立议题。",
      items: {
        type: "object",
        required: ["name", "description"],
        properties: { name: { type: "string", description: BILINGUAL_NAME_DESC }, description: { type: "string", description: "核心问题与研究联系。" } },
      },
    },
  },
  issue: {
    definition: { type: "string", description: "议题的对象与范围。" },
    core_tension: { type: "string", description: "问题中的冲突或未决关系。" },
    significance: { type: "string", description: "对认识与实践的影响。" },
    epistemic_barrier: { type: "string", description: "限制解答的知识或方法障碍。" },
    counter_intuition: { type: "string", description: "与通常直觉的差异。" },
    historical_genesis: { type: "string", description: "历史形成与关键转折。" },
    holistic_understanding: { type: "string", description: "对当前对象的综合理解。" },
    boundary_conditions: { ...STRING_ARRAY, description: "议题适用的条件。" },
    sub_issues: { type: "array", description: "直属子问题。", items: classifiedNamedItem("子问题的内容与范围。") },
    stakeholder_perspectives: {
      type: "array",
      description: "相关群体及其立场。",
      items: {
        type: "object",
        required: ["stakeholder", "perspective"],
        properties: { stakeholder: { type: "string" }, perspective: { type: "string", description: "立场的主张与依据。" } },
      },
    },
    theories: {
      type: "array",
      description: "回应当前议题的理论。",
      items: {
        type: "object",
        required: ["name", "status", "brief"],
        properties: {
          name: { type: "string", description: BILINGUAL_NAME_DESC },
          status: { type: "string", enum: THEORY_STATUSES, description: "理论在当前议题中的学术状态。" },
          brief: { type: "string", description: "理论如何回应议题。" },
        },
      },
    },
  },
  theory: {
    definition: { type: "string", description: "理论的主张与解释范围。" },
    axioms: {
      type: "array",
      description: "公理、假设、理想化或模型前提。",
      items: {
        type: "object",
        required: ["statement", "justification"],
        properties: { statement: { type: "string" }, justification: { type: "string", description: "采用此前提的理由。" } },
      },
    },
    logical_structure: { type: "string", description: "从前提到结论的论证结构。" },
    core_predictions: { ...STRING_ARRAY, description: "预测或形式推论。" },
    limitations: { ...STRING_ARRAY, description: "适用限制与未解释的问题。" },
    historical_genesis: { type: "string", description: "历史形成与关键转折。" },
    holistic_understanding: { type: "string", description: "对当前对象的综合理解。" },
    sub_theories: { type: "array", description: "直属理论子项。", items: classifiedNamedItem("主张与范围。") },
    entities: {
      type: "array",
      description: "理论使用的实体、变量或构件。",
      items: {
        type: "object",
        required: ["name", "role", "attributes"],
        properties: { name: { type: "string", description: BILINGUAL_NAME_DESC }, role: { type: "string" }, attributes: { type: "string" } },
      },
    },
    mechanisms: {
      type: "array",
      description: "理论中的机制或形式关系。",
      items: {
        type: "object",
        required: ["name", "process", "function"],
        properties: { name: { type: "string", description: BILINGUAL_NAME_DESC }, process: { type: "string" }, function: { type: "string" } },
      },
    },
  },
  entity: {
    definition: { type: "string", description: "实体的含义与适用范围。" },
    classification: {
      anyOf: [
        {
          type: "object",
          required: ["genus", "differentia"],
          properties: { genus: { type: "string" }, differentia: { type: "string" } },
        },
        {
          type: "array",
          items: {
            type: "object",
            required: ["classification_basis", "genus", "differentia"],
            properties: {
              classification_basis: { type: "string" },
              genus: { type: "string" },
              differentia: { type: "string" },
            },
          },
        },
      ],
    },
    properties: {
      type: "array",
      description: "实体的属性。",
      items: {
        type: "object",
        required: ["name", "type", "description"],
        properties: {
          name: { type: "string" },
          type: { type: "string", enum: PROPERTY_TYPES },
          description: { type: "string" },
        },
      },
    },
    states: {
      type: "array",
      description: "同一实体的状态或模式。",
      items: {
        type: "object",
        required: ["name", "description"],
        properties: { name: { type: "string" }, description: { type: "string" } },
      },
    },
    constraints: { ...STRING_ARRAY, description: "存在或运作的限制。" },
    distinguishing_features: { ...STRING_ARRAY, description: "与邻近概念的区分依据。" },
    holistic_understanding: { type: "string", description: "对当前对象的综合理解。" },
    composition: {
      type: "object",
      required: ["has_parts", "part_of"],
      properties: { has_parts: STRING_ARRAY, part_of: { type: "string" } },
    },
    examples: { ...STRING_ARRAY, description: "属于该实体类别的具体实例。" },
    counter_examples: { ...STRING_ARRAY, description: "易混淆且不满足定义的对象及区分依据。" },
  },
  mechanism: {
    definition: { type: "string", description: "机制连接的条件、过程与结果。" },
    trigger_conditions: { ...STRING_ARRAY, description: "启动条件或前置状态。" },
    operates_on: {
      type: "array",
      description: "直接作用的对象。",
      items: {
        type: "object",
        required: ["entity", "role"],
        properties: { entity: { type: "string" }, role: { type: "string" } },
      },
    },
    inputs: { ...STRING_ARRAY, description: "所需资源或信号。" },
    outputs: { ...STRING_ARRAY, description: "直接产生的结果。" },
    side_effects: { ...STRING_ARRAY, description: "伴随产生的非目标结果。" },
    termination_conditions: { ...STRING_ARRAY, description: "机制停止的条件。" },
    causal_chain: {
      type: "array",
      description: "有序的因果步骤。",
      items: {
        type: "object",
        required: ["step", "description", "interaction"],
        properties: { step: { type: "number" }, description: { type: "string" }, interaction: { type: "string" } },
      },
    },
    modulation: {
      type: "array",
      description: "促进、抑制或调节因素。",
      items: {
        type: "object",
        required: ["factor", "effect", "mechanism"],
        properties: {
          factor: { type: "string" },
          effect: { type: "string", enum: MODULATION_EFFECTS },
          mechanism: { type: "string" },
        },
      },
    },
    holistic_understanding: { type: "string", description: "对当前对象的综合理解。" },
  },
};

// ============================================================================
// ResponseFormat 构造器
// ============================================================================

export function getDefineResponseFormat(): ChatResponseFormat {
  const candidate: JsonSchemaNode = {
    type: "object",
    required: ["standard_name_cn", "standard_name_en", "confidence_score"],
    properties: {
      standard_name_cn: { type: "string", minLength: 0 },
      standard_name_en: { type: "string", minLength: 0 },
      confidence_score: { type: "number", minimum: 0, maximum: 1 },
    },
  };
  return wrapFormat("define_preview", {
    type: "object",
    required: ["classification_result"],
    properties: {
      classification_result: {
        type: "object",
        description: "各类型的规范中英文名称与匹配度；无可靠名称用空字符串。",
        required: [...CR_TYPES],
        properties: Object.fromEntries(CR_TYPES.map((type) => [type, candidate])),
      },
    },
  });
}

export function getTagResponseFormat(): ChatResponseFormat {
  return wrapFormat("tag_output", {
    type: "object",
    required: ["aliases", "tags"],
    properties: { aliases: STRING_ARRAY, tags: STRING_ARRAY },
  });
}

export function getWritePhaseResponseFormat(type: CRType, stageId: WriteTaskStageId): Result<ChatResponseFormat> {
  const stage = getWriteStages(type).find((item) => item.id === stageId);
  if (!stage) {
    return err("E101_INVALID_INPUT", `类型 ${type} 不支持写作阶段 ${stageId}`);
  }
  const source = WRITE_FIELD_SCHEMAS[type];
  const properties: Record<string, JsonSchemaNode> = {};
  for (const field of stage.fields) {
    const schema = source[field];
    if (!schema) {
      return err("E500_INTERNAL_ERROR", `缺少字段 Schema: ${type}.${field}`);
    }
    properties[field] = schema;
  }
  return ok(wrapFormat(`write_${type}_${stageId}`, {
    type: "object",
    required: [...stage.fields],
    properties,
  }));
}

export function getPatchResponseFormat(name: "verify_fix_patches" | "revise_patches" = "verify_fix_patches"): ChatResponseFormat {
  return wrapFormat(name, {
    type: "object",
    required: ["patches"],
    properties: {
      patches: {
        type: "array",
        items: {
          type: "object",
          required: ["issueIndex", "action", "target", "replacement", "reason"],
          properties: {
            issueIndex: { type: "integer", minimum: 1 },
            action: { type: "string", enum: ["replace", "delete", "manual_only"] },
            target: { type: "string", minLength: 0 },
            replacement: { type: "string", minLength: 0 },
            reason: { type: "string" },
          },
        },
      },
    },
  });
}

export function getMergeResponseFormat(): ChatResponseFormat {
  return wrapFormat("merge_draft", {
    type: "object",
    required: ["body", "name", "aliases", "tags", "parents", "sourceUids", "conflicts"],
    properties: {
      body: { type: "string" },
      name: { type: "string" },
      aliases: STRING_ARRAY,
      tags: STRING_ARRAY,
      parents: STRING_ARRAY,
      sourceUids: STRING_ARRAY,
      conflicts: STRING_ARRAY,
    },
  });
}

// ============================================================================
// JSON 解析、清洗与手写校验器
// ============================================================================

function stripOptionalJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(`{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i.exec(trimmed);
  return match ? match[2].trim() : trimmed;
}

/** 解析 JSON 字符串（容忍单层 ```json 围栏），并清理泄漏的提示词 XML 标签与常见 LaTeX 损坏。 */
export function parseAndSanitizeJson(raw: string | unknown): Result<unknown> {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const cleaned = stripOptionalJsonFence(raw);
    if (!cleaned) {
      return err("E210_MODEL_OUTPUT_INVALID", "模型返回了空内容，无法解析 JSON");
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch (cause) {
      return err("E210_MODEL_OUTPUT_INVALID", `模型输出不是合法 JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return err("E210_MODEL_OUTPUT_INVALID", "模型输出必须是 JSON 对象");
  }
  const tagCleaned = sanitizeExtendedValue(sanitizeStructuredValue(parsed));
  return ok(repairLatexInJsonValue(tagCleaned).value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateNode(value: unknown, node: JsonSchemaNode, pathLabel: string): string | null {
  if (node.anyOf) {
    const errors: string[] = [];
    for (const branch of node.anyOf) {
      const failure = validateNode(value, branch, pathLabel);
      if (failure === null) return null;
      errors.push(failure);
    }
    return `${pathLabel} 不符合任一允许结构 (${errors.join("；")})`;
  }

  switch (node.type) {
    case "null":
      return value === null ? null : `${pathLabel} 应为 null`;
    case "string":
      if (typeof value !== "string") return `${pathLabel} 应为字符串`;
      if (node.enum && !node.enum.includes(value)) return `${pathLabel} 必须是 ${node.enum.join("/")} 之一`;
      if (node.minLength !== undefined && value.length < node.minLength) return `${pathLabel} 长度不足`;
      return null;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${pathLabel} 应为有限数值`;
      if (node.minimum !== undefined && value < node.minimum) return `${pathLabel} 小于最小值 ${node.minimum}`;
      if (node.maximum !== undefined && value > node.maximum) return `${pathLabel} 大于最大值 ${node.maximum}`;
      return null;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `${pathLabel} 应为整数`;
      if (node.minimum !== undefined && value < node.minimum) return `${pathLabel} 小于最小值 ${node.minimum}`;
      if (node.maximum !== undefined && value > node.maximum) return `${pathLabel} 大于最大值 ${node.maximum}`;
      return null;
    case "array":
      if (!Array.isArray(value)) return `${pathLabel} 应为数组`;
      if (node.items) {
        for (let i = 0; i < value.length; i++) {
          const failure = validateNode(value[i], node.items, `${pathLabel}[${i}]`);
          if (failure !== null) return failure;
        }
      }
      return null;
    case "object": {
      if (!isRecord(value)) return `${pathLabel} 应为对象`;
      const required = node.required ?? [];
      for (const key of required) {
        if (!Object.hasOwn(value, key)) return `${pathLabel} 缺少必填字段 ${key}`;
      }
      if (node.properties) {
        if (node.additionalProperties === false) {
          for (const key of Object.keys(value)) {
            if (!Object.hasOwn(node.properties, key)) return `${pathLabel} 包含未声明字段 ${key}`;
          }
        }
        for (const [key, propSchema] of Object.entries(node.properties)) {
          if (!Object.hasOwn(value, key)) continue;
          const failure = validateNode(value[key], propSchema, `${pathLabel}.${key}`);
          if (failure !== null) return failure;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

export function validateDefineOutput(raw: string | unknown): Result<DefinePreview> {
  const parsed = parseAndSanitizeJson(raw);
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value)) return err("E210_MODEL_OUTPUT_INVALID", "概念识别输出应为对象");

  // 兼容 prompts/base/operations/define.md 线协议（classification_result）与内部 candidates 形态
  if (isRecord(parsed.value.classification_result)) {
    const schema = getDefineResponseFormat().json_schema.schema as JsonSchemaNode;
    const failure = validateNode(parsed.value, schema, "$");
    if (failure) return err("E210_MODEL_OUTPUT_INVALID", `概念识别输出无效: ${failure}`);
    const map = parsed.value.classification_result as Record<
      CRType,
      { standard_name_cn: string; standard_name_en: string; confidence_score: number }
    >;
    const candidates = {} as Record<CRType, DefineCandidate>;
    for (const type of CR_TYPES) {
      const item = map[type];
      candidates[type] = {
        name: { chinese: item.standard_name_cn.trim(), english: item.standard_name_en.trim() },
        confidence: item.confidence_score,
      };
    }
    const coreDefinition = typeof parsed.value.coreDefinition === "string" ? parsed.value.coreDefinition.trim() : "";
    return ok({ candidates, coreDefinition });
  }

  if (isRecord(parsed.value.candidates) && typeof parsed.value.coreDefinition === "string") {
    const candidates = {} as Record<CRType, DefineCandidate>;
    for (const type of CR_TYPES) {
      const item = parsed.value.candidates[type];
      if (!isRecord(item) || typeof item.chinese !== "string" || typeof item.english !== "string" || typeof item.confidence !== "number" || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
        return err("E210_MODEL_OUTPUT_INVALID", `概念识别输出无效: $.candidates.${type} 结构非法`);
      }
      candidates[type] = {
        name: { chinese: item.chinese.trim(), english: item.english.trim() },
        confidence: item.confidence,
      };
    }
    return ok({ candidates, coreDefinition: parsed.value.coreDefinition.trim() });
  }

  return err("E210_MODEL_OUTPUT_INVALID", "概念识别输出缺少 classification_result 字段");
}

export function validateTagOutput(raw: string | unknown): Result<{ aliases: string[]; tags: string[] }> {
  const parsed = parseAndSanitizeJson(raw);
  if (!parsed.ok) return parsed;
  const schema = getTagResponseFormat().json_schema.schema as JsonSchemaNode;
  const failure = validateNode(parsed.value, schema, "$");
  if (failure) return err("E210_MODEL_OUTPUT_INVALID", `标签输出无效: ${failure}`);
  return ok(parsed.value as { aliases: string[]; tags: string[] });
}

export function validateWriteStageOutput(
  type: CRType,
  stageId: WriteTaskStageId,
  raw: string | unknown,
): Result<Record<string, unknown>> {
  const format = getWritePhaseResponseFormat(type, stageId);
  if (!format.ok) return format;
  const parsed = parseAndSanitizeJson(raw);
  if (!parsed.ok) return parsed;
  const schema = format.value.json_schema.schema as JsonSchemaNode;
  const failure = validateNode(parsed.value, schema, "$");
  if (failure) return err("E210_MODEL_OUTPUT_INVALID", `写作阶段 ${type}:${stageId} 输出无效: ${failure}`);
  return ok(parsed.value as Record<string, unknown>);
}

export function validatePatchOutput(raw: string | unknown): Result<{ patches: VerifyFixPatch[] }> {
  const parsed = parseAndSanitizeJson(raw);
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value)) return err("E210_MODEL_OUTPUT_INVALID", "补丁输出应为对象");

  const extraKeys = Object.keys(parsed.value).filter((key) => key !== "patches");
  if (extraKeys.length > 0) {
    return err("E210_MODEL_OUTPUT_INVALID", `补丁输出包含未声明字段: ${extraKeys.join(", ")}`);
  }
  const rawPatches = parsed.value.patches;
  if (!Array.isArray(rawPatches)) {
    return err("E210_MODEL_OUTPUT_INVALID", "补丁输出缺少 patches 数组");
  }

  const patches: VerifyFixPatch[] = [];
  for (let i = 0; i < rawPatches.length; i++) {
    const item = rawPatches[i];
    if (!isRecord(item)) {
      return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}] 应为对象`);
    }
    const isWireFormat = "action" in item || "target" in item;
    const allowed = isWireFormat
      ? new Set(["issueIndex", "action", "target", "replacement", "reason"])
      : new Set(["issueIndex", "original", "replacement", "reason"]);
    const unknown = Object.keys(item).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}] 包含未声明字段: ${unknown.join(", ")}`);
    }

    let original = "";
    let replacement = "";
    if (isWireFormat) {
      const action = item.action;
      if (action !== "replace" && action !== "delete" && action !== "manual_only") {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].action 必须为 replace/delete/manual_only`);
      }
      if (typeof item.target !== "string") {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].target 应为字符串`);
      }
      if (typeof item.replacement !== "string") {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].replacement 应为字符串`);
      }
      original = action === "manual_only" ? "" : item.target;
      replacement = action === "replace" ? item.replacement : "";
    } else {
      if (typeof item.original !== "string") {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].original 应为字符串`);
      }
      if (typeof item.replacement !== "string") {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].replacement 应为字符串`);
      }
      original = item.original;
      replacement = item.replacement;
    }

    if (typeof item.reason !== "string") {
      return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].reason 应为字符串`);
    }
    let issueIndex: number | undefined;
    if (item.issueIndex !== undefined && item.issueIndex !== null) {
      if (typeof item.issueIndex !== "number" || !Number.isInteger(item.issueIndex) || item.issueIndex < 1) {
        return err("E210_MODEL_OUTPUT_INVALID", `$.patches[${i}].issueIndex 应为正整数或 null`);
      }
      issueIndex = item.issueIndex;
    }
    patches.push({
      ...(issueIndex !== undefined ? { issueIndex } : {}),
      original,
      replacement,
      reason: item.reason,
    });
  }
  return ok({ patches });
}

export function validateMergeOutput(raw: string | unknown): Result<MergeDraftOutput> {
  const parsed = parseAndSanitizeJson(raw);
  if (!parsed.ok) return parsed;
  const schema = getMergeResponseFormat().json_schema.schema as JsonSchemaNode;
  const failure = validateNode(parsed.value, schema, "$");
  if (failure) return err("E210_MODEL_OUTPUT_INVALID", `合并输出无效: ${failure}`);

  const draft = parsed.value as MergeDraftOutput;
  if (/^\s*---\s*(?:\r?\n|$)/.test(draft.body)) {
    return err("E210_MODEL_OUTPUT_INVALID", "合并正文不应包含 YAML frontmatter");
  }
  return ok(draft);
}
