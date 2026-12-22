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
生成 sub_theories、entities、mechanisms。
sub_theories 只列直接包含或专门化的子理论（竞争理论、历史前身与应用领域不列入）；entities 只列本理论直接使用且可独立命名的对象及其作用；mechanisms 只列本理论直接使用的相互作用变化过程（定律、定理与推导步骤不作机制）。
</task_instruction>
