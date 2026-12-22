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
生成 holistic_understanding、composition、examples、counter_examples。
{{BASE_HOLISTIC_RULES}}
composition.has_parts 只列直接构成部分，composition.part_of 只写直接所属系统，不混入上位类别（无则写“不适用”）；examples 与 counter_examples 分别列满足定义的实例与易混淆反例（单一实例不把属性当实例）。
</task_instruction>
