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
生成 definition、classification、properties、states、constraints、distinguishing_features。
definition 保持具体指称并区分归类与实例；classification 仅按有实质区分价值的主流通行标准给出最近上位类与种差（classification_basis 写简短维度或标准名，异名同依据合并）；其余字段依次说明属性与条件、可区分状态或模式、存在或运作限制、与邻近概念的判别依据。
</task_instruction>
