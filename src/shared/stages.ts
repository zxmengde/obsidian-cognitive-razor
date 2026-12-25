/**
 * 知识类型、写作阶段与章节标题的唯一真源
 */

import { CR_TYPES, TASK_STAGE_IDS } from "./types";
import type { CRType, QueueTaskType, TaskStageId, WriteTaskStageId } from "./types";

export type StageCommitPolicy = "frontmatter" | "content" | "report" | "cards" | "draft";

export interface StageDefinition {
  readonly id: TaskStageId;
  readonly order: number;
  readonly role: QueueTaskType;
  readonly conceptTypes: readonly CRType[];
  readonly fields: readonly string[];
  readonly label: string;
  /** 相对于 prompts/ 目录的模板路径（不含 .md 后缀）。 */
  readonly promptTemplateKey: string;
  readonly outputSchemaKey: string;
  readonly commitPolicy: StageCommitPolicy;
}

export const CR_TYPE_LABELS: Readonly<Record<CRType, string>> = Object.freeze({
  domain: "领域",
  issue: "议题",
  theory: "理论",
  entity: "实体",
  mechanism: "机制",
});

export const TASK_TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  define: "概念识别",
  tag: "标签与别名",
  write: "撰写正文",
  index: "语义索引",
  verify: "事实核查",
  merge: "重复合并",
  cards: "记忆卡片",
});

export const STAGE_LABELS: Readonly<Record<TaskStageId, string>> = Object.freeze({
  tag: "生成标签",
  core: "撰写核心",
  narrative: "撰写叙事",
  structure: "撰写结构",
  process: "撰写过程",
  synthesis: "撰写综合",
  verify: "事实核查",
  cards: "生成卡片",
  merge: "生成合并稿",
});

/** 各类型在正文渲染与合并稿中的固定二级标题（顺序即正文顺序）。 */
export const FIELD_HEADINGS: Readonly<Record<string, string>> = Object.freeze({
  definition: "定义",
  core_questions: "核心问题",
  methodology: "方法论",
  boundaries: "边界",
  historical_genesis: "历史脉络",
  holistic_understanding: "整体理解",
  sub_domains: "下属领域",
  issues: "核心议题",
  core_tension: "核心张力",
  significance: "重要性",
  epistemic_barrier: "认识障碍",
  counter_intuition: "反直觉点",
  boundary_conditions: "边界条件",
  sub_issues: "下属议题",
  stakeholder_perspectives: "各方视角",
  theories: "相关理论",
  axioms: "前提",
  logical_structure: "逻辑结构",
  core_predictions: "核心预言",
  limitations: "局限性",
  sub_theories: "下属理论",
  entities: "核心实体",
  mechanisms: "关键机制",
  classification: "分类体系",
  properties: "核心属性",
  states: "状态与演化",
  constraints: "约束条件",
  distinguishing_features: "区分特征",
  composition: "组成结构",
  examples: "典型例子",
  counter_examples: "反例与边界",
  trigger_conditions: "触发条件",
  operates_on: "作用对象",
  inputs: "输入",
  outputs: "输出",
  side_effects: "副作用",
  termination_conditions: "终止条件",
  causal_chain: "因果链条",
  modulation: "调控因素",
});

const ALL_TYPES = Object.freeze([...CR_TYPES]) as readonly CRType[];

function writeStage(
  type: CRType,
  id: WriteTaskStageId,
  order: number,
  fields: readonly string[],
): StageDefinition {
  return {
    id,
    order,
    role: "write",
    conceptTypes: Object.freeze([type]),
    fields,
    label: STAGE_LABELS[id],
    promptTemplateKey: `phases/${type}/${id}`,
    outputSchemaKey: `${type}:${id}`,
    commitPolicy: "content",
  };
}

export const STAGE_CATALOG: readonly StageDefinition[] = [
  {
    id: "tag",
    order: 10,
    role: "tag",
    conceptTypes: ALL_TYPES,
    fields: [],
    label: STAGE_LABELS.tag,
    promptTemplateKey: "base/operations/tag",
    outputSchemaKey: "tag",
    commitPolicy: "frontmatter",
  },
  writeStage("domain", "core", 20, ["definition", "core_questions", "methodology", "boundaries"]),
  writeStage("domain", "narrative", 30, ["historical_genesis", "holistic_understanding"]),
  writeStage("domain", "structure", 40, ["sub_domains", "issues"]),
  writeStage("issue", "core", 20, ["definition", "core_tension", "significance", "epistemic_barrier", "counter_intuition"]),
  writeStage("issue", "narrative", 30, ["historical_genesis", "holistic_understanding", "boundary_conditions"]),
  writeStage("issue", "structure", 40, ["sub_issues", "stakeholder_perspectives", "theories"]),
  writeStage("theory", "core", 20, ["definition", "axioms", "logical_structure", "core_predictions", "limitations"]),
  writeStage("theory", "narrative", 30, ["historical_genesis", "holistic_understanding"]),
  writeStage("theory", "structure", 40, ["sub_theories", "entities", "mechanisms"]),
  writeStage("entity", "core", 20, ["definition", "classification", "properties", "states", "constraints", "distinguishing_features"]),
  writeStage("entity", "synthesis", 30, ["holistic_understanding", "composition", "examples", "counter_examples"]),
  writeStage("mechanism", "core", 20, ["definition", "trigger_conditions", "operates_on", "inputs", "outputs", "side_effects", "termination_conditions"]),
  writeStage("mechanism", "process", 30, ["causal_chain", "modulation"]),
  writeStage("mechanism", "synthesis", 40, ["holistic_understanding"]),
  {
    id: "verify",
    order: 100,
    role: "verify",
    conceptTypes: ALL_TYPES,
    fields: [],
    label: STAGE_LABELS.verify,
    promptTemplateKey: "base/operations/verify",
    outputSchemaKey: "verify",
    commitPolicy: "report",
  },
] as const;

const STAGE_ROLES: ReadonlyMap<TaskStageId, QueueTaskType> = (() => {
  const map = new Map<TaskStageId, QueueTaskType>([
    ["cards", "cards"],
    ["merge", "merge"],
  ]);
  for (const s of STAGE_CATALOG) {
    map.set(s.id, s.role);
  }
  for (const id of TASK_STAGE_IDS) {
    if (!map.has(id)) throw new Error(`Missing stage role for ${id}`);
  }
  return map;
})();

export function getStageRole(stageId: TaskStageId): QueueTaskType {
  const role = STAGE_ROLES.get(stageId);
  if (!role) throw new Error(`Unknown stage: ${stageId}`);
  return role;
}

export function isWriteStage(stageId: TaskStageId): stageId is WriteTaskStageId {
  return getStageRole(stageId) === "write";
}

export function getWriteStages(type: CRType): readonly StageDefinition[] {
  return STAGE_CATALOG.filter((s) => s.role === "write" && s.conceptTypes.includes(type));
}

export function getStageDefinition(type: CRType | undefined, stageId: TaskStageId): StageDefinition | undefined {
  return STAGE_CATALOG.find((s) => s.id === stageId && (type === undefined || s.conceptTypes.includes(type)));
}

/** 返回指定类型在正文/合并稿中的固定二级标题列表。 */
export function getSectionHeadingsForType(type: CRType): string[] {
  const headings: string[] = [];
  for (const stage of getWriteStages(type)) {
    for (const field of stage.fields) {
      headings.push(FIELD_HEADINGS[field] ?? field);
    }
  }
  return headings;
}
