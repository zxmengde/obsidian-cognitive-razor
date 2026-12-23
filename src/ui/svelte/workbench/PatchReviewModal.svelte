<!--
  PatchReviewModal.svelte — 局部修改的审阅与应用弹窗

  核查修复与局部修订共用；补丁从哪里来由调用方的 generate 决定。
  - 可安全应用的修改默认勾选，可逐条取消
  - 无法唯一定位、重叠或需要取舍的项目说明原因，不强改
  - 写回前由服务核对全文快照，冲突时提示重新生成
-->
<script lang="ts">
    import { onDestroy, onMount } from 'svelte';
    import { getWorkbenchContext } from '../../bridge/context';
    import type { Result } from '../../../types';
    import type { VerifyFixApplyResult, VerifyFixPlan } from '../../../core/verify-fix-service';
    import type { VerifyFixPatchItem } from '../../../core/verify-fix-patch';
    import ModalShell from '../../components/ModalShell.svelte';
    import Button from '../../components/Button.svelte';
    import InlineAlert from '../../components/InlineAlert.svelte';
    import { toSafeErrorFeedback, type UiFeedback } from '../../error-feedback';

    let {
        title,
        generate,
        onclose,
        onapplied,
    }: {
        title: string;
        generate: (signal: AbortSignal) => Promise<Result<VerifyFixPlan>>;
        onclose: () => void;
        onapplied: (result: VerifyFixApplyResult) => void;
    } = $props();

    const ctx = getWorkbenchContext();
    const t = ctx.i18n.messages;
    const vi = t.workbench.verifyIssues;
    const detailsToggleLabels = { expand: t.common.details.expand, collapse: t.common.details.collapse };
    const titleId = $props.id();

    let plan = $state<VerifyFixPlan | null>(null);
    let selected = $state<Record<string, boolean>>({});
    let generating = $state(false);
    let applying = $state(false);
    let feedback = $state<UiFeedback | null>(null);
    let startedAt = $state(0);
    let now = $state(Date.now());
    let controller: AbortController | null = null;
    let ticker: number | undefined;
    let disposed = false;

    const elapsedSeconds = $derived(Math.max(0, Math.floor((now - startedAt) / 1000)));
    const readyPatches = $derived(plan?.patches.filter((p) => p.status === 'ready') ?? []);
    const selectedIds = $derived(readyPatches.filter((p) => selected[p.id]).map((p) => p.id));
    const manualCount = $derived((plan?.patches.length ?? 0) - readyPatches.length);

    function stopTimer(): void {
        if (ticker !== undefined) {
            window.clearInterval(ticker);
            ticker = undefined;
        }
    }

    function abortGeneration(): void {
        if (controller && !controller.signal.aborted) {
            controller.abort('patch review cancelled');
        }
        controller = null;
        stopTimer();
    }

    async function startGenerate(): Promise<void> {
        if (generating || applying) return;
        abortGeneration();
        plan = null;
        selected = {};
        feedback = null;
        generating = true;
        startedAt = Date.now();
        now = startedAt;
        controller = new AbortController();
        ticker = window.setInterval(() => { now = Date.now(); }, 1000);

        try {
            const res = await generate(controller.signal);
            if (disposed) return;
            if (res.ok) {
                plan = res.value;
                selected = Object.fromEntries(
                    res.value.patches
                        .filter((p) => p.status === 'ready')
                        .map((p) => [p.id, true]),
                );
            } else {
                feedback = toSafeErrorFeedback(res.error, vi.fixFailed);
            }
        } catch (error) {
            if (!disposed) feedback = toSafeErrorFeedback(error, vi.fixFailed);
        } finally {
            stopTimer();
            controller = null;
            if (!disposed) generating = false;
        }
    }

    async function handleApply(): Promise<void> {
        if (!plan || applying || selectedIds.length === 0) return;
        applying = true;
        feedback = null;
        try {
            const res = await ctx.application.verify.applyFix(plan, selectedIds);
            if (disposed) return;
            if (res.ok) {
                onapplied(res.value);
            } else {
                // 通用的冲突文案讲的是任务队列，这里真正的原因是正文已变。
                feedback = res.error.code === 'E320_TASK_CONFLICT'
                    ? { level: 'warning', message: vi.fixConflict }
                    : toSafeErrorFeedback(res.error, vi.fixApplyFailed);
            }
        } catch (error) {
            if (!disposed) feedback = toSafeErrorFeedback(error, vi.fixApplyFailed);
        } finally {
            if (!disposed) applying = false;
        }
    }

    function handleCancel(): void {
        if (applying) return;
        abortGeneration();
        onclose();
    }

    /** 核查按问题列出；修订只有一条指令，逐条重复它没有意义，改用该处修改的说明。 */
    function headingOf(patch: VerifyFixPatchItem): string {
        return plan?.mode === 'revise' ? patch.reason || patch.issueTitle : `${patch.issueIndex}. ${patch.issueTitle}`;
    }

    function togglePatch(id: string, checked: boolean): void {
        selected = { ...selected, [id]: checked };
    }

    onMount(() => {
        void startGenerate();
    });

    onDestroy(() => {
        disposed = true;
        abortGeneration();
    });
</script>

<ModalShell {titleId} wide dismissible={!applying} oncancel={handleCancel} onsubmit={() => void handleApply()}>
    <div class="cr-vfix-head">
        <h2 id={titleId} class="cr-vfix-title">{title}</h2>
        {#if plan}
            <p class="cr-vfix-summary">
                {ctx.i18n.format('workbench.verifyIssues.fixSummary', {
                    total: String(plan.patches.length),
                    ready: String(readyPatches.length),
                    manual: String(manualCount),
                    model: plan.model,
                    seconds: (plan.elapsedMs / 1000).toFixed(1),
                })}
            </p>
        {/if}
    </div>

    {#if generating}
        <!-- 计时每秒变化，不放进播报区，避免读屏反复打断。 -->
        <div class="cr-vfix-loading">
            <span class="cr-loading-spinner" aria-hidden="true"></span>
            <span role="status">{vi.fixGenerating}</span>
            <span class="cr-vfix-elapsed" aria-hidden="true">{ctx.i18n.format('workbench.createConcept.elapsed', { seconds: elapsedSeconds })}</span>
        </div>
    {:else if feedback}
        <InlineAlert level={feedback.level} message={feedback.message} details={feedback.details} {detailsToggleLabels} />
    {/if}

    {#if plan}
        {#if readyPatches.length === 0}
            <p class="cr-vfix-empty">{vi.fixNoReady}</p>
        {/if}
        <ul class="cr-vfix-list">
            {#each plan.patches as patch (patch.id)}
                {@const isReady = patch.status === 'ready'}
                <li class="cr-vfix-item" class:is-disabled={!isReady}>
                    <div class="cr-vfix-item-head">
                        <input
                            type="checkbox"
                            checked={isReady && Boolean(selected[patch.id])}
                            disabled={!isReady || applying}
                            aria-label={headingOf(patch)}
                            onchange={(event) => togglePatch(patch.id, event.currentTarget.checked)}
                        />
                        <div class="cr-vfix-item-meta">
                            <span class="cr-vfix-item-title">{headingOf(patch)}</span>
                            <span class="cr-vfix-badge" class:is-ready={isReady}>
                                {#if isReady && patch.lineNumber}
                                    {ctx.i18n.format('workbench.verifyIssues.fixLine', { line: String(patch.lineNumber) })}
                                {:else}
                                    {vi.fixStatus[patch.status]}
                                {/if}
                            </span>
                        </div>
                    </div>
                    {#if patch.reason && plan.mode !== 'revise'}
                        <p class="cr-vfix-reason">{patch.reason}</p>
                    {/if}
                    {#if patch.target || patch.replacement}
                        <div class="cr-vfix-diff">
                            {#if patch.target}
                                <del class="cr-vfix-diff-del"><span class="cr-vfix-sign" aria-hidden="true">−</span><span>{patch.target}</span></del>
                            {/if}
                            {#if patch.action === 'delete'}
                                <div class="cr-vfix-diff-note">{vi.fixDeleteLabel}</div>
                            {:else if patch.replacement}
                                <ins class="cr-vfix-diff-add"><span class="cr-vfix-sign" aria-hidden="true">+</span><span>{patch.replacement}</span></ins>
                            {/if}
                        </div>
                    {/if}
                </li>
            {/each}
        </ul>
    {/if}

    {#snippet footer()}
        <div class="cr-vfix-footer">
            <Button variant="ghost" disabled={applying} onclick={handleCancel}>{t.common.cancel}</Button>
            {#if !generating}
                <Button variant="secondary" disabled={applying} onclick={() => void startGenerate()}>{vi.fixRegenerate}</Button>
            {/if}
            {#if plan}
                <Button
                    variant="primary"
                    loading={applying}
                    disabled={generating || selectedIds.length === 0}
                    onclick={() => void handleApply()}
                >
                    {applying
                        ? vi.fixApplying
                        : ctx.i18n.format('workbench.verifyIssues.fixApply', { count: String(selectedIds.length) })}
                </Button>
            {/if}
        </div>
    {/snippet}
</ModalShell>

<style>
    .cr-vfix-head { display: flex; flex-direction: column; gap: var(--cr-space-1); margin-bottom: var(--cr-space-4); }
    .cr-vfix-title { margin: 0; font-size: var(--cr-font-base); font-weight: 600; color: var(--cr-text-normal); }
    .cr-vfix-summary { margin: 0; font-size: var(--cr-font-xs); color: var(--cr-text-muted); }
    .cr-vfix-loading { display: flex; align-items: center; gap: var(--cr-space-2); padding: var(--cr-space-4) 0; color: var(--cr-text-muted); font-size: var(--cr-font-sm); }
    .cr-vfix-elapsed { margin-left: auto; font-size: var(--cr-font-xs); font-variant-numeric: tabular-nums; }
    .cr-vfix-empty { margin: 0 0 var(--cr-space-3); font-size: var(--cr-font-sm); color: var(--cr-text-muted); }
    .cr-vfix-list { list-style: none; margin: var(--cr-space-3) 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--cr-space-3); }
    .cr-vfix-item { border: 1px solid var(--cr-border); border-radius: var(--cr-radius-sm); padding: var(--cr-space-3); display: flex; flex-direction: column; gap: var(--cr-space-2); background: var(--cr-bg-secondary); }
    .cr-vfix-item.is-disabled .cr-vfix-item-title { color: var(--cr-text-muted); }
    .cr-vfix-item-head { display: flex; align-items: flex-start; gap: var(--cr-space-2); }
    .cr-vfix-item-head input { margin-top: 3px; flex-shrink: 0; }
    .cr-vfix-item-meta { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--cr-space-2); flex: 1; min-width: 0; }
    .cr-vfix-item-title { font-size: var(--cr-font-sm); font-weight: 500; color: var(--cr-text-normal); overflow-wrap: anywhere; }
    .cr-vfix-badge { font-size: var(--cr-font-xs); padding: 0 var(--cr-space-1h); border-radius: var(--cr-radius-sm); border: 1px solid var(--cr-border); color: var(--cr-text-muted); white-space: nowrap; }
    .cr-vfix-badge.is-ready { color: var(--cr-text-normal); }
    .cr-vfix-reason { margin: 0; font-size: var(--cr-font-xs); color: var(--cr-text-muted); }
    .cr-vfix-diff { display: flex; flex-direction: column; gap: var(--cr-space-1); font-size: var(--cr-font-xs); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
    .cr-vfix-diff-del { display: flex; gap: var(--cr-space-1h); padding: var(--cr-space-1h) var(--cr-space-2); border-radius: var(--cr-radius-sm); background: var(--cr-overlay-error-10); color: var(--cr-text-normal); text-decoration: none; }
    .cr-vfix-diff-add { display: flex; gap: var(--cr-space-1h); padding: var(--cr-space-1h) var(--cr-space-2); border-radius: var(--cr-radius-sm); background: var(--cr-overlay-success-10); color: var(--cr-text-normal); text-decoration: none; }
    .cr-vfix-diff-note { font-size: var(--cr-font-xs); color: var(--cr-text-muted); padding: var(--cr-space-half) var(--cr-space-2); }
    .cr-vfix-sign { font-weight: 700; flex-shrink: 0; user-select: none; }
    .cr-vfix-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: var(--cr-space-2); }
</style>
