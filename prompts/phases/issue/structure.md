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
生成 sub_issues、stakeholder_perspectives、theories。
sub_issues 只列可直接分解的子问题；stakeholder_perspectives 区分实际表态与处境归纳；theories 只列直接回应本议题、可独立命名的理论（按证据填 status），仅经子议题间接相关的不列入。
</task_instruction>
