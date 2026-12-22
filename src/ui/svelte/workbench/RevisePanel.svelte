<!--
  RevisePanel.svelte — 当前笔记的「局部修订」输入面板

  在工作台内写下修改要求或粘贴资料摘录，提交后由 PatchReviewModal 逐条审阅再写入。
  草稿由父组件按笔记保存：收起面板或切到别的笔记复制资料，都不丢失已写内容。
-->
<script lang="ts">
    import type { TFile } from 'obsidian';
    import { getWorkbenchContext } from '../../bridge/context';
    import Button from '../../components/Button.svelte';
    import PatchReviewModal from './PatchReviewModal.svelte';
    import { showActionFeedback } from '../../feedback';
    import type { VerifyFixApplyResult } from '../../../core/verify-fix-service';

    let {
        activeFile,
        instruction = $bindable(),
        disabled = false,
        onclose,
    }: {
        activeFile: TFile;
        instruction: string;
        disabled?: boolean;
        onclose: () => void;
    } = $props();

    const ctx = getWorkbenchContext();
    const t = ctx.i18n.messages;
    const product = t.workbench.product;

    let reviewing = $state(false);
    const canSubmit = $derived(instruction.trim().length > 0 && !disabled);

    function submit(): void {
        if (canSubmit) reviewing = true;
    }

    function handleKeydown(event: KeyboardEvent): void {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
        event.preventDefault();
        submit();
    }

    function handleApplied(result: VerifyFixApplyResult): void {
        reviewing = false;
        instruction = '';
        showActionFeedback(
            { level: 'success', message: ctx.i18n.format('workbench.product.reviseApplied', { applied: result.appliedCount }) },
            activeFile.path,
        );
        onclose();
    }

    /** 打开面板就是为了输入，光标直接落在输入框。 */
    function focusOnOpen(node: HTMLTextAreaElement): void {
        node.focus({ preventScroll: true });
    }
</script>

<div class="cr-revise-panel">
    <textarea
        class="cr-revise-input"
        rows="4"
        bind:value={instruction}
        use:focusOnOpen
        placeholder={product.revisePlaceholder}
        aria-label={product.reviseTitle}
        onkeydown={handleKeydown}
    ></textarea>
    <p class="cr-section-hint">{product.reviseHint}</p>
    <div class="cr-revise-actions">
        <Button variant="ghost" size="sm" onclick={onclose}>{t.common.cancel}</Button>
        <Button variant="primary" size="sm" disabled={!canSubmit} onclick={submit}>{product.reviseGenerate}</Button>
    </div>
</div>

{#if reviewing}
    <PatchReviewModal
        title={product.reviseModalTitle}
        generate={(signal) => ctx.application.verify.generateRevision(activeFile.path, instruction, signal)}
        onclose={() => { reviewing = false; }}
        onapplied={handleApplied}
    />
{/if}

<style>
    .cr-revise-panel { display: flex; flex-direction: column; gap: var(--cr-space-2); }
    .cr-revise-input { width: 100%; min-height: 76px; padding: var(--cr-space-2) var(--cr-space-3); border: 1px solid var(--cr-border); border-radius: var(--cr-field-radius); background: var(--cr-bg-field); color: var(--cr-text-normal); font: inherit; font-size: var(--cr-font-sm); line-height: var(--cr-line-height-body); resize: vertical; }
    .cr-revise-input:focus { border-color: var(--cr-border-focus); }
    .cr-revise-actions { display: flex; justify-content: flex-end; gap: var(--cr-space-2); }
</style>
