<system_instructions>
{{BASE_KNOWLEDGE_POLICY}}

{{BASE_WRITE_POLICY}}

{{BASE_OUTPUT_FORMAT}}
</system_instructions>

<context_slots>
<concept_info>
{{CTX_META}}
</concept_info>
<previously_generated>
{{CTX_PREVIOUS}}
</previously_generated>
</context_slots>

{{BASE_HIERARCHY_RULES}}

<task_instruction>
生成 sub_domains 与 issues。
sub_domains 只列独立、学界通行的直属分支；禁列“其他…”兜底桶、统计目录或会议分轨式的复合打包桶、活动、研发流程或单类器材；优先采用通行宽泛学科名，无须强加父领域视角后缀。issues 只列直接属于本领域、学界已有稳定通行称谓的基础性或研究生级核心专业问题（避免仅列宽泛科普未解之谜），不拼造自造长题名，仅经子领域间接相关的不列入。
</task_instruction>
