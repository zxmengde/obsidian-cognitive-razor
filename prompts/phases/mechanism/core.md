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

<task_instruction>
生成 definition、trigger_conditions、operates_on、inputs、outputs、side_effects、termination_conditions。
界定机制的条件、过程与结果；持续机制不强造单次启停事件；operates_on、inputs、outputs 分别写直接作用对象及角色、所需输入与直接输出；side_effects 只写相对明确目标的伴随结果。
</task_instruction>
