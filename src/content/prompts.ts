/**
 * 提示词加载、边界防护、库内上下文与语义索引文本构造。
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { App, TFile } from "obsidian";
import { getWriteStages, STAGE_CATALOG } from "../shared/stages";
import type {
  CRFrontmatter,
  CRType,
  ChatMessage,
  ConfirmedConcept,
  INotesStore,
  Result,
  WriteTaskStageId,
} from "../shared/types";
import {
  err,
  escapeReservedPromptTags,
  extractLinkTarget,
  formatConceptName,
  ok,
  RESERVED_PROMPT_TAGS,
  stripVerifyReport,
} from "../shared/utils";

/** 26 个提示词文件实际用到的全部保留标签（含 shared/utils.ts 的基础集合）。 */
const EXTENDED_PROMPT_TAGS = Array.from(
  new Set([
    ...RESERVED_PROMPT_TAGS,
    "alias_rules",
    "cards_rules",
    "classification_rules",
    "concept_info",
    "concept_input",
    "concept_metadata",
    "content_to_verify",
    "coverage_rules",
    "field_rules",
    "fix_rules",
    "hierarchy_rules",
    "holistic_rules",
    "issues_to_fix",
    "merge_input",
    "merge_rules",
    "metadata",
    "naming_rules",
    "note_body",
    "phase_instructions",
    "previously_generated",
    "report_selection",
    "revise_rules",
    "revision_instruction",
    "source_body",
    "tag_rules",
    "verification_rules",
    "web_search_policy",
    "writing_rules",
  ]),
);

const EXTENDED_TAG_BODY = `\\/?(?:${EXTENDED_PROMPT_TAGS.join("|")})(?:\\s[^<>]*?)?\\/?`;
const EXTENDED_RAW_TAG_RE = new RegExp(`<(${EXTENDED_TAG_BODY})>`, "gi");
const EXTENDED_ESCAPED_TAG_RE = new RegExp(`&lt;(${EXTENDED_TAG_BODY})&gt;`, "gi");

/** 供基础组件注入的占位符映射。 */
export const BASE_COMPONENT_MAP = Object.freeze({
  "{{BASE_KNOWLEDGE_POLICY}}": "knowledge-policy",
  "{{BASE_OUTPUT_FORMAT}}": "output-format",
  "{{BASE_WRITE_POLICY}}": "write-policy",
  "{{BASE_HOLISTIC_RULES}}": "holistic-rules",
  "{{BASE_HIERARCHY_RULES}}": "hierarchy-rules",
} as const);

const OPERATION_TEMPLATE_KEYS = Object.freeze({
  define: "base/operations/define",
  tag: "base/operations/tag",
  verify: "base/operations/verify",
  "verify-fix": "base/operations/verify-fix",
  revise: "base/operations/revise",
  cards: "base/operations/cards",
  merge: "base/operations/merge",
} as const);

export type OperationPromptKey = keyof typeof OPERATION_TEMPLATE_KEYS;

const MAX_PARENT_NOTES = 2;
const MAX_PARENT_EXCERPT_CHARS = 550;
const MAX_EXISTING_NAMES = 60;
const MAX_SEMANTIC_INDEX_TEXT_CHARS = 12_000;

/** 转义动态文本中所有提示词保留标签，避免用户输入污染 XML 边界。 */
export function escapePromptTags(text: string): string {
  const escaped = escapeReservedPromptTags(text);
  return escaped.includes("<") ? escaped.replace(EXTENDED_RAW_TAG_RE, "&lt;$1&gt;") : escaped;
}

/**
 * 清理模型输出中意外泄漏的扩展提示词标签，并还原被转义的原文标签；
 * 严格保护围栏代码块（``` / ~~~）与行内代码。
 */
export function sanitizeExtendedModelText(text: string): string {
  if (!text) return text;
  const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(EXTENDED_RAW_TAG_RE, "")
        .replace(EXTENDED_ESCAPED_TAG_RE, "<$1>");
    })
    .join("");
}

/** 递归清理结构化对象中的扩展提示词标签。 */
export function sanitizeExtendedValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeExtendedModelText(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeExtendedValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeExtendedValue(v);
    }
    return out as T;
  }
  return value;
}

function injectBaseComponents(
  template: string,
  components: Readonly<Record<string, string>>,
): Result<string> {
  let content = template;
  const missing: string[] = [];
  for (const [placeholder, name] of Object.entries(BASE_COMPONENT_MAP)) {
    if (!content.includes(placeholder)) continue;
    const value = components[name];
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    content = content.split(placeholder).join(value);
  }
  if (missing.length > 0) {
    return err("E102_CONFIG_ERROR", `基础提示词组件缺失: ${missing.join(", ")}`);
  }
  return ok(content);
}

/** 单遍替换 `{{slot}}`，避免插入的笔记内容被二次扫描或注入其他占位符。 */
function renderTemplate(
  template: string,
  slots: Readonly<Record<string, string>>,
  optionalSlots: readonly string[] = [],
): Result<string> {
  const unreplaced: string[] = [];
  const prompt = template.replace(/\{\{([^}]+)\}\}/g, (placeholder, key: string) => {
    if (Object.hasOwn(slots, key)) return escapePromptTags(slots[key]);
    if (optionalSlots.includes(key)) return "";
    unreplaced.push(placeholder);
    return placeholder;
  });
  if (unreplaced.length > 0) {
    return err("E101_INVALID_INPUT", `提示词存在未替换变量: ${unreplaced.join(", ")}`);
  }
  return ok(prompt);
}

/** 将运行时上下文插入最后一个 `<task_instruction>` 之前，保持任务锚点清晰。 */
export function insertContextBeforeTask(prompt: string, context: string): Result<string> {
  const trimmed = context.trim();
  if (!trimmed) return ok(prompt);
  const taskPos = prompt.lastIndexOf("<task_instruction>");
  if (taskPos < 0) {
    return err("E102_CONFIG_ERROR", "提示词缺少 <task_instruction> 区块");
  }
  return ok(`${prompt.slice(0, taskPos).trimEnd()}\n\n${trimmed}\n\n${prompt.slice(taskPos).trimStart()}`);
}

/** 将渲染后的完整提示词拆分为 system 与 user 两条消息。 */
export function splitPromptIntoMessages(prompt: string): Result<ChatMessage[]> {
  const match = prompt.match(/<system_instructions>([\s\S]*?)<\/system_instructions>/);
  if (!match || !match[1].trim()) {
    return err("E102_CONFIG_ERROR", "提示词缺少有效的 <system_instructions> 区块");
  }
  const systemContent = match[1].trim();
  const userContent = prompt.replace(/<system_instructions>[\s\S]*?<\/system_instructions>/, "").trim();
  return ok([
    { role: "system", content: systemContent },
    { role: "user", content: userContent },
  ]);
}

export interface PromptServiceOptions {
  /** 插件根目录绝对路径，其下须包含 `prompts/` 子目录。 */
  pluginDir: string;
  /** 可选自定义文件读取器（便于测试隔离）。 */
  readTextFile?: (absolutePath: string) => Promise<string>;
}

/** 全部 26 个提示词模板的逻辑路径（不含 `.md` 后缀）。 */
export function listPromptTemplateKeys(): string[] {
  const baseKeys = Object.values(BASE_COMPONENT_MAP).map((name) => `base/${name}`);
  const opKeys = Object.values(OPERATION_TEMPLATE_KEYS);
  const phaseKeys = STAGE_CATALOG.filter((stage) => stage.role === "write").map(
    (stage) => stage.promptTemplateKey,
  );
  return [...baseKeys, ...opKeys, ...phaseKeys];
}

export class PromptService {
  private readonly promptsDir: string;
  private readonly readTextFile: (absolutePath: string) => Promise<string>;
  private readonly baseComponents = new Map<string, string>();
  private readonly templates = new Map<string, string>();
  private loaded = false;

  constructor(options: PromptServiceOptions) {
    this.promptsDir = path.join(options.pluginDir, "prompts");
    this.readTextFile = options.readTextFile ?? ((filePath) => readFile(filePath, "utf8"));
  }

  /** 预加载全部基础组件、操作模板与 14 个写作阶段模板。 */
  async preload(): Promise<Result<void>> {
    this.baseComponents.clear();
    this.templates.clear();
    this.loaded = false;

    const componentNames = Object.values(BASE_COMPONENT_MAP);
    const errors: string[] = [];

    const componentMap: Record<string, string> = {};
    await Promise.all(
      componentNames.map(async (name) => {
        try {
          const fullPath = path.join(this.promptsDir, "base", `${name}.md`);
          const content = await this.readTextFile(fullPath);
          if (!content.trim()) throw new Error("文件内容为空");
          this.baseComponents.set(name, content);
          componentMap[name] = content;
        } catch (cause) {
          errors.push(`base/${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }),
    );

    if (errors.length > 0) {
      return err("E102_CONFIG_ERROR", `加载基础提示词失败: ${errors.join("; ")}`);
    }

    const templateKeys = [
      ...Object.values(OPERATION_TEMPLATE_KEYS),
      ...STAGE_CATALOG.filter((stage) => stage.role === "write").map((stage) => stage.promptTemplateKey),
    ];

    await Promise.all(
      templateKeys.map(async (key) => {
        try {
          const fullPath = path.join(this.promptsDir, ...key.split("/")) + ".md";
          const raw = await this.readTextFile(fullPath);
          if (!raw.trim()) throw new Error("文件内容为空");
          const injected = injectBaseComponents(raw, componentMap);
          if (!injected.ok) {
            errors.push(`${key}: ${injected.error.message}`);
            return;
          }
          if (!injected.value.includes("<system_instructions>") || !injected.value.includes("<context_slots>")) {
            errors.push(`${key}: 缺少必需的 XML 区块`);
            return;
          }
          this.templates.set(key, injected.value);
        } catch (cause) {
          errors.push(`${key}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }),
    );

    if (errors.length > 0) {
      return err("E102_CONFIG_ERROR", `加载提示词模板失败: ${errors.join("; ")}`);
    }

    this.loaded = true;
    return ok(undefined);
  }

  /** 清空内存缓存并重新从磁盘加载全部提示词。 */
  async reload(): Promise<Result<void>> {
    return this.preload();
  }

  hasTemplate(key: string): boolean {
    return this.templates.has(key);
  }

  getCachedTemplateCount(): number {
    return this.baseComponents.size + this.templates.size;
  }

  private async ensureLoaded(): Promise<Result<void>> {
    if (this.loaded) return ok(undefined);
    return this.preload();
  }

  private async buildFromKey(
    key: string,
    slots: Readonly<Record<string, string>>,
    optionalSlots: readonly string[] = [],
    vaultContext?: string,
  ): Promise<Result<ChatMessage[]>> {
    const ready = await this.ensureLoaded();
    if (!ready.ok) return ready;

    const template = this.templates.get(key);
    if (!template) {
      return err("E102_CONFIG_ERROR", `未找到提示词模板: ${key}`);
    }

    const rendered = renderTemplate(template, slots, optionalSlots);
    if (!rendered.ok) return rendered;

    let fullPrompt = rendered.value;
    if (vaultContext && vaultContext.trim()) {
      const inserted = insertContextBeforeTask(fullPrompt, vaultContext);
      if (!inserted.ok) return inserted;
      fullPrompt = inserted.value;
    }

    return splitPromptIntoMessages(fullPrompt);
  }

  buildDefine(input: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.define, { CTX_INPUT: input });
  }

  buildTag(meta: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.tag, { CTX_META: meta });
  }

  buildWritePhase(
    type: CRType,
    stageId: WriteTaskStageId,
    slots: { meta: string; previous?: string; vaultContext?: string },
  ): Promise<Result<ChatMessage[]>> {
    const stage = getWriteStages(type).find((item) => item.id === stageId);
    if (!stage) {
      return Promise.resolve(err("E101_INVALID_INPUT", `类型 ${type} 不支持写作阶段 ${stageId}`));
    }
    // 仅在 core 阶段注入 <vault_context>，保持后续阶段缓存前缀稳定。
    const vaultContext = stageId === "core" ? slots.vaultContext : undefined;
    return this.buildFromKey(
      stage.promptTemplateKey,
      { CTX_META: slots.meta, CTX_PREVIOUS: slots.previous ?? "" },
      ["CTX_PREVIOUS"],
      vaultContext,
    );
  }

  buildVerify(meta: string, content: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.verify, { CTX_META: meta, CTX_CURRENT: content });
  }

  buildVerifyFix(body: string, issues: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS["verify-fix"], { CTX_BODY: body, CTX_ISSUES: issues });
  }

  buildRevise(body: string, instruction: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.revise, { CTX_BODY: body, CTX_INSTRUCTION: instruction });
  }

  buildCards(sourceBody: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.cards, { CTX_CURRENT: sourceBody });
  }

  buildMerge(mergeInput: string): Promise<Result<ChatMessage[]>> {
    return this.buildFromKey(OPERATION_TEMPLATE_KEYS.merge, { CTX_CURRENT: mergeInput });
  }

  /** 使用已预加载的内存模板同步渲染完整提示词文本（供 PromptBuilderPort 零 I/O 调用）。 */
  renderSync(
    key: string,
    slots: Readonly<Record<string, string>>,
    optionalSlots: readonly string[] = [],
    vaultContext?: string,
  ): Result<string> {
    if (!this.loaded) {
      return err("E310_INVALID_STATE", "提示词模板尚未预加载");
    }
    const template = this.templates.get(key);
    if (!template) {
      return err("E102_CONFIG_ERROR", `缺少提示词模板: ${key}`);
    }
    const rendered = renderTemplate(template, slots, optionalSlots);
    if (!rendered.ok) return rendered;
    return vaultContext ? insertContextBeforeTask(rendered.value, vaultContext) : rendered;
  }
}

// ============================================================================
// <vault_context> 轻量库内上下文构造
// ============================================================================

function readMarkdownSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const section of body.split(/^##[ \t]+/m).slice(1)) {
    const lineEnd = section.indexOf("\n");
    const heading = (lineEnd < 0 ? section : section.slice(0, lineEnd)).trim();
    if (!sections.has(heading)) {
      sections.set(heading, lineEnd < 0 ? "" : section.slice(lineEnd).trim());
    }
  }
  return sections;
}

function clipText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function stripFrontmatterAndReport(raw: string): string {
  const withoutFm = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  return stripVerifyReport(withoutFm);
}

/** 从笔记全文中提取「定义」与「边界/边界条件/局限性」精炼摘录。 */
export function extractParentSummaryExcerpt(content: string, maxChars = MAX_PARENT_EXCERPT_CHARS): string {
  const body = stripFrontmatterAndReport(content)
    .replace(/^#[ \t]+.+$/m, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const sections = readMarkdownSections(body);
  const definition = sections.get("定义") ?? "";
  const boundary = sections.get("边界") ?? sections.get("边界条件") ?? sections.get("局限性") ?? "";
  if (!definition && !boundary) return clipText(body, maxChars);

  const definitionBudget = Math.max(Math.floor(maxChars / 2), maxChars - boundary.length);
  const definitionExcerpt = clipText(definition, definitionBudget);
  const boundaryExcerpt = clipText(boundary, maxChars - definitionExcerpt.length);
  return [
    definitionExcerpt ? `【定义】${definitionExcerpt}` : "",
    boundaryExcerpt ? `【边界】${boundaryExcerpt}` : "",
  ].filter(Boolean).join("\n");
}

export interface VaultContextDeps {
  app?: App;
  notesStore: Pick<INotesStore, "listKnowledgeFiles"> & Partial<Pick<INotesStore, "readNote">>;
  readFileContent?: (file: TFile) => Promise<string>;
}

/**
 * 构造紧凑的 `<vault_context>` 区块：
 * 1. 最多 2 个直属父节点的「定义 / 边界」摘录（单篇约 550 字）；
 * 2. 最多 60 个同类型既有知识节点规范名。
 * 父节点缺失或不可读时静默跳过，不阻塞写作。
 */
export async function buildVaultContext(
  concept: ConfirmedConcept,
  deps: VaultContextDeps,
): Promise<string> {
  const sections: string[] = [];
  const allNotes = deps.notesStore.listKnowledgeFiles();

  // 1. 直属父节点摘录
  const parentExcerpts: string[] = [];
  const seenPaths = new Set<string>();
  for (const rawParent of concept.parents) {
    if (parentExcerpts.length >= MAX_PARENT_NOTES) break;
    const target = extractLinkTarget(rawParent);
    if (!target) continue;

    let file: TFile | null = deps.app?.metadataCache?.getFirstLinkpathDest(target, "") ?? null;
    if (!file) {
      const normalized = target.toLowerCase();
      const matched = allNotes.find((entry) => {
        const entryPath = entry.file.path.replace(/\.md$/i, "").toLowerCase();
        return entry.file.basename.toLowerCase() === normalized
          || entry.frontmatter.name.toLowerCase() === normalized
          || entryPath === normalized
          || entryPath.endsWith(`/${normalized}`);
      });
      file = matched?.file ?? null;
    }
    if (!file || seenPaths.has(file.path)) continue;
    seenPaths.add(file.path);

    try {
      let content = "";
      if (deps.readFileContent) {
        content = await deps.readFileContent(file);
      } else if (deps.app?.vault?.cachedRead) {
        content = await deps.app.vault.cachedRead(file);
      } else if (deps.notesStore.readNote) {
        const read = await deps.notesStore.readNote(file);
        if (read.ok) content = read.value.raw;
      }
      const excerpt = extractParentSummaryExcerpt(content);
      if (excerpt) {
        parentExcerpts.push(`- ${escapePromptTags(file.basename)}：\n${escapePromptTags(excerpt)}`);
      }
    } catch {
      // 父节点不可读时跳过，避免阻塞写作主流程
    }
  }

  if (parentExcerpts.length > 0) {
    sections.push(`直属上位条目口径（供承接范围与避免重复展开；正文中须直接写具体概念名，禁止写作“父节点/父概念/两个父…”）：\n${parentExcerpts.join("\n")}`);
  }

  // 2. 同类型既有知识节点名
  const selfNames = new Set([formatConceptName(concept.name), concept.name.chinese.trim()].filter(Boolean));
  const siblings = deps.notesStore
    .listKnowledgeFiles(concept.type)
    .map((entry) => entry.file.basename)
    .filter((name) => !selfNames.has(name))
    .sort()
    .slice(0, MAX_EXISTING_NAMES);
  const uniqueSiblings = Array.from(new Set(siblings));
  if (uniqueSiblings.length > 0) {
    sections.push(`同类型已有节点（引用时优先沿用既有规范名）：${uniqueSiblings.map(escapePromptTags).join("、")}`);
  }

  if (sections.length === 0) return "";
  return `<vault_context>\n${sections.join("\n\n")}\n</vault_context>`;
}

// ============================================================================
// 语义索引文本构造
// ============================================================================

function uniqueNonEmpty(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * 生成用于向量嵌入的规范文本：剥离 frontmatter 与核查报告块，
 * 保留名称、去重别名、类型、标签与截断后的正文。
 */
export function buildSemanticIndexText(
  frontmatter: Pick<CRFrontmatter, "name" | "type"> & Partial<Pick<CRFrontmatter, "aliases" | "tags">>,
  body: string,
  maxChars = MAX_SEMANTIC_INDEX_TEXT_CHARS,
): string {
  const name = frontmatter.name.trim();
  const aliases = uniqueNonEmpty(frontmatter.aliases).filter((alias) => alias !== name);
  const tags = uniqueNonEmpty(frontmatter.tags);

  const head: string[] = [name];
  if (aliases.length > 0) head.push(aliases.join("\n"));

  const tail: string[] = [`类型: ${frontmatter.type}`];
  if (tags.length > 0) tail.push(`标签: ${tags.join(", ")}`);

  const fixedLength = [...head, ...tail].join("\n").length;
  const bodyBudget = Math.max(0, maxChars - fixedLength - 1);
  const cleanedBody = stripFrontmatterAndReport(body).trim().slice(0, bodyBudget);

  if (cleanedBody) head.push(cleanedBody);
  head.push(...tail);
  return head.join("\n").slice(0, maxChars);
}
