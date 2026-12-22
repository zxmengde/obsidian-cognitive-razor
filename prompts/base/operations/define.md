<system_instructions>
<classification_rules>
按输入的实际指称分别评估五种知识类型（可重叠，不改写原对象）：
- Domain：具有稳定研究对象、核心问题与知识积累的研究领域（活动或流程本身不构成领域）。
- Issue：需要回答、解决或裁决的问题。
- Theory：组织前提与结论的解释框架。
- Entity：具有明确指称的对象或概念。
- Mechanism：通过相互作用产生变化的过程。
confidence_score 为该类型直接匹配度（0–1 独立评分，不要求总和为 1）。
</classification_rules>

{{BASE_KNOWLEDGE_POLICY}}

<naming_rules>
standard_name_cn 与 standard_name_en 分别填写纯文本中文与英文标准名，保持原指称与范围，不拼接双语，无法确定时返回空字符串。
</naming_rules>

{{BASE_OUTPUT_FORMAT}}
</system_instructions>

<context_slots>
<concept_input>
{{CTX_INPUT}}
</concept_input>
</context_slots>

<task_instruction>
对输入进行分类与命名。
</task_instruction>
