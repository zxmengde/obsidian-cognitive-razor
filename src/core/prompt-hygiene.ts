/**
 * 提示词边界防护。
 *
 * 数据进入提示词前，其中的保留标签转义为字面量，不能冒充指令区块；普通 Markdown、
 * 公式（如 $a < b$）与其他 HTML 不受影响。模型因此只会看到转义形式的数据标签，
 * 回答里的裸标签便是泄露的提示词边界，转义标签则是要还原的笔记原文。
 */

import { markdownCodeMask } from "../utils/markdown-literals";

/** 与 prompts/ 及请求组装代码使用的标签一致，由 prompt-hygiene.test.ts 核对。 */
const RESERVED_PROMPT_TAGS = [
  "system_instructions",
  "context_slots",
  "task_instruction",
  "phase_instructions",
  "knowledge_policy",
  "writing_rules",
  "field_rules",
  "hierarchy_rules",
  "output_schema",
  "output_format",
  "web_search_policy",
  "classification_rules",
  "naming_rules",
  "alias_rules",
  "tag_rules",
  "coverage_rules",
  "verification_rules",
  "report_selection",
  "merge_rules",
  "cards_rules",
  "fix_rules",
  "revise_rules",
  "concept_input",
  "concept_metadata",
  "concept_info",
  "previously_generated",
  "metadata",
  "content_to_verify",
  "merge_input",
  "source_body",
  "source_package",
  "note_body",
  "issues_to_fix",
  "revision_instruction",
  "vault_context",
  "write_stage",
] as const;

const TAG_BODY = `\\/?(?:${RESERVED_PROMPT_TAGS.join("|")})(?:\\s[^<>]*?)?\\/?`;
const RAW_TAG = new RegExp(`<(${TAG_BODY})>`, "gi");
const ESCAPED_TAG = new RegExp(`&lt;(${TAG_BODY})&gt;`, "gi");

/** 转义动态文本中的保留标签，防止数据逃逸到指令区。 */
export function escapePromptSlotValue(value: string): string {
  return value.includes("<") ? value.replace(RAW_TAG, "&lt;$1&gt;") : value;
}

/** 删除回答中泄露的提示词标签（代码内除外），再把转义过的原文标签还原。 */
export function cleanModelText(text: string): string {
  let result = text;
  if (result.search(RAW_TAG) >= 0) {
    const code = markdownCodeMask(result);
    const stripped = result.replace(RAW_TAG, (tag, _body: string, offset: number) => code[offset] ? tag : "");
    // 独占一行的首尾标签去掉后会留下空行。
    if (stripped !== result) result = stripped.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
  }
  return result.includes("&lt;") ? result.replace(ESCAPED_TAG, "<$1>") : result;
}
