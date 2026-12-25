/**
 * Cognitive Razor 内容引擎统一导出：
 * 提示词管理、零依赖 Schema 与校验、Markdown 渲染/LaTeX 修复/引文插入、
 * 核查问题解析与勾选、局部补丁引擎、未建红链扫描。
 */

export {
  BASE_COMPONENT_MAP,
  PromptService,
  buildSemanticIndexText,
  buildVaultContext,
  escapePromptTags,
  extractParentSummaryExcerpt,
  insertContextBeforeTask,
  listPromptTemplateKeys,
  sanitizeExtendedModelText,
  sanitizeExtendedValue,
  splitPromptIntoMessages,
  type OperationPromptKey,
  type PromptServiceOptions,
  type VaultContextDeps,
} from "./prompts";

export {
  getDefineResponseFormat,
  getMergeResponseFormat,
  getPatchResponseFormat,
  getTagResponseFormat,
  getWritePhaseResponseFormat,
  parseAndSanitizeJson,
  validateDefineOutput,
  validateMergeOutput,
  validatePatchOutput,
  validateTagOutput,
  validateWriteStageOutput,
  type JsonSchemaNode,
  type MergeDraftOutput,
} from "./schemas";

export {
  formatCitationReferenceList,
  insertPositionedCitations,
  markdownCodeMask,
  normalizeCitationLinkUrls,
  normalizeClassificationBasis,
  normalizeExternalHttpUrl,
  renderNoteMarkdown,
  renderStructuredFields,
  repairLatexInJsonValue,
  repairLatexText,
  unwrapMarkdownCodeFence,
} from "./renderer";

export {
  parseVerifyIssues,
  parseVerifyReport,
  setIssueCheckedInText,
  toggleIssueChecked,
  type ParsedVerifyReport,
} from "./verify-issues";

export {
  applyPatchesAtomically,
  extractEditableParts,
  locatePatches,
  previewPatchedContent,
  type EditableNoteParts,
  type PatchApplyResult,
} from "./patch";

export {
  scanRedlinks,
  scanRedlinksFromMap,
  splitStandardName,
  type RedlinkScanMapInput,
  type RedlinkScanResult,
} from "./redlinks";
