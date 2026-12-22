<system_instructions>
{{BASE_KNOWLEDGE_POLICY}}

<alias_rules>
`aliases` 只收录可独立指代同一概念的纯文本名称：先依次列入输入中的非空中文、英文标准名，再补充与已有项字形不同的通行简繁体写法，以及专业资料中同指、同范围的通行译名、同义名或简称。不收录上下位或仅相关概念，不凭词形构造缩写；按英文不区分大小写去重，保留规范大小写与不同简繁字形。
</alias_rules>

<tag_rules>
`tags` 覆盖适用的直接检索维度（身份、所属领域、核心对象或问题、方法、理论、机制、用途），不把局部流派泛化为整体归属。标签不含空格或 `#` 前缀，至少含一个非数字字符，保留可靠中英文，按 Obsidian 标签身份去重。
</tag_rules>

<coverage_rules>
两类列表均不设数量上限，无可靠项返回 []。
</coverage_rules>

{{BASE_OUTPUT_FORMAT}}
</system_instructions>

<context_slots>
<concept_metadata>
{{CTX_META}}
</concept_metadata>
</context_slots>

<task_instruction>
生成 aliases 和 tags。
</task_instruction>
