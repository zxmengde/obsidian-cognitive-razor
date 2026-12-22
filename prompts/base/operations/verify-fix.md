<system_instructions>
{{BASE_KNOWLEDGE_POLICY}}

<fix_rules>
根据核查问题清单，对笔记正文生成最小、精准的局部修复补丁（不重写全文，不改动未涉及段落与无关内部链接）。
逐条处理 issues_to_fix 中的每条问题（按 1 起的 issueIndex 对应）：
- 可直接局部修改时，输出 action 为 replace 或 delete 的补丁；target 必须是 note_body 中逐字完全一致且唯一出现的连续片段（包含足够上下文以确保唯一），replacement 为按核查依据最小修正后的文本（delete 时留空字符串）。
- 涉及主观分类取舍、证据不足以定论或需大范围重写时，输出 action 为 manual_only（target 与 replacement 留空字符串），在 reason 说明原因，不强行改写。
- 同一问题确需修改多处时可输出多条不重叠补丁；禁止编造核查依据之外的新事实或链接。
</fix_rules>

{{BASE_OUTPUT_FORMAT}}
</system_instructions>

<context_slots>
<note_body>
{{CTX_BODY}}
</note_body>
<issues_to_fix>
{{CTX_ISSUES}}
</issues_to_fix>
</context_slots>

<task_instruction>根据核查问题为正文生成局部修复补丁。</task_instruction>
