<!--
  RedlinksPanel.svelte — 新建概念区下方的「待建红链」

  没有红链时不占位置；有则只显示一行标题与数量，展开后可勾选并批量创建。
  数据来自 Obsidian 的内存链接缓存，链接重新解析后自动刷新。
-->
<script lang="ts">
    import { SvelteMap, SvelteSet } from 'svelte/reactivity';
    import { getWorkbenchContext } from '../../bridge/context';
    import Button from '../../components/Button.svelte';
    import Icon from '../../components/Icon.svelte';
    import InlinePanel from '../../components/InlinePanel.svelte';
    import type { RedlinkCandidate } from '../../../core/redlink-scanner';
    import { CR_TYPES, type CRType } from '../../../types';
    import { toSafeErrorFeedback } from '../../error-feedback';
    import { showActionFeedback } from '../../feedback';
    import { taskSettingsSummary } from '../../settings-summaries';

    /** 只列引用最多的一批，「全选」一次也不会超过这个数量。 */
    const VISIBLE_LIMIT = 50;
    const SOURCE_NAMES = 2;
    const RESCAN_DELAY_MS = 500;

    const ctx = getWorkbenchContext();
    const t = ctx.i18n.messages;
    const text = t.workbench.redlinks;
    const redlinks = ctx.application.redlinks;
    const panelId = $props.id();

    let settings = $state.raw(ctx.settingsApplication.getSettings());
    let candidates = $state.raw<RedlinkCandidate[]>(redlinks.scan());
    let expanded = $state(false);
    let submitting = $state(false);
    const selected = new SvelteSet<string>();
    const chosenTypes = new SvelteMap<string, CRType>();

    $effect(() => {
        let timer: number | undefined;
        const rescan = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(refresh, RESCAN_DELAY_MS);
        };
        const resolved = ctx.app.metadataCache.on('resolved', rescan);
        let directories = JSON.stringify(ctx.settingsApplication.getSettings().directoryScheme);
        const unsubscribe = ctx.settingsApplication.subscribeSettings((next) => {
            settings = next;
            // 只有目录方案会改变哪些链接算作知识节点，其他设置变化不必重扫全库。
            const nextDirectories = JSON.stringify(next.directoryScheme);
            if (nextDirectories === directories) return;
            directories = nextDirectories;
            rescan();
        });
        return () => { window.clearTimeout(timer); ctx.app.metadataCache.offref(resolved); unsubscribe(); };
    });

    const keyOf = (item: RedlinkCandidate) => item.linkedPath ?? item.title;
    const visible = $derived(candidates.slice(0, VISIBLE_LIMIT));
    const chosen = $derived(visible.filter((item) => selected.has(keyOf(item))));
    const unavailable = $derived(Boolean(settings.providers && settings.taskModels
        && (taskSettingsSummary(settings, 'tag').issue || taskSettingsSummary(settings, 'write').issue)));
    const canSubmit = $derived(chosen.length > 0 && !submitting && !unavailable);

    function refresh(): void {
        candidates = redlinks.scan();
    }

    function toggle(key: string, checked: boolean): void {
        if (checked) selected.add(key);
        else selected.delete(key);
    }

    function selectAll(): void {
        for (const item of visible) selected.add(keyOf(item));
    }

    function describeSources(sources: string[]): string {
        const names = sources.slice(0, SOURCE_NAMES).map((path) => path.split('/').pop()?.replace(/\.md$/i, '')).join(text.separator);
        return sources.length > SOURCE_NAMES
            ? ctx.i18n.format('workbench.redlinks.sourcesMore', { names, count: sources.length })
            : ctx.i18n.format('workbench.redlinks.sources', { names });
    }

    async function submit(): Promise<void> {
        if (!canSubmit) return;
        submitting = true;
        const batch = chosen.map((item) => ({ ...item, targetType: chosenTypes.get(keyOf(item)) ?? item.targetType }));
        try {
            const result = await redlinks.create(batch);
            if (result.ok) {
                const { started, failed } = result.value;
                // 未能启动的条目保持勾选，便于处理后重试。
                const failedNames = new Set(failed.map((item) => item.name));
                for (const item of batch) if (!failedNames.has(item.title)) selected.delete(keyOf(item));
                showActionFeedback(failed.length > 0
                    ? { level: 'warning', message: ctx.i18n.format('expand.startedWithFailures', { started, failed: failed.length }), details: [...failedNames].join(text.separator) }
                    : { level: 'success', message: ctx.i18n.format('expand.started', { count: started }) });
            } else {
                showActionFeedback(toSafeErrorFeedback(result.error, t.workbench.notifications.unknownFailure));
            }
        } catch (error) {
            showActionFeedback(toSafeErrorFeedback(error, t.workbench.notifications.unknownFailure));
        } finally {
            submitting = false;
            refresh();
        }
    }

    function handleKeydown(event: KeyboardEvent): void {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
        event.preventDefault();
        void submit();
    }
</script>

{#if candidates.length > 0 || expanded}
    <div class="cr-redlinks">
        <button type="button" class="cr-redlinks__toggle" aria-expanded={expanded} aria-controls={panelId} onclick={() => expanded = !expanded}>
            <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={16} />
            <span>{text.title}</span>
            <span class="cr-redlinks__count">{candidates.length}</span>
        </button>
        <InlinePanel id={panelId} label={text.title} {expanded} onclose={() => expanded = false}>
            {#if candidates.length === 0}
                <p class="cr-section-hint">{text.empty}</p>
            {:else}
                <p class="cr-section-hint">{text.hint}</p>
                <div class="cr-redlinks__bar">
                    <Button variant="ghost" size="sm" disabled={submitting || chosen.length === visible.length} onclick={selectAll}>{t.expand.selectAll}</Button>
                    <Button variant="ghost" size="sm" disabled={submitting || chosen.length === 0} onclick={() => selected.clear()}>{t.expand.deselectAll}</Button>
                </div>
                <ul class="cr-redlinks__list">
                    {#each visible as item, index (keyOf(item))}
                        {@const key = keyOf(item)}
                        <li class="cr-redlinks__item">
                            <input type="checkbox" id={`${panelId}-${index}`} checked={selected.has(key)} disabled={submitting}
                                onchange={(event) => toggle(key, event.currentTarget.checked)} onkeydown={handleKeydown} />
                            <label for={`${panelId}-${index}`} title={item.sources.slice(0, 20).join('\n')}>
                                <span class="cr-redlinks__name">{item.title}</span>
                                <span class="cr-redlinks__meta">{ctx.i18n.format('workbench.redlinks.references', { count: item.references })} · {describeSources(item.sources)}</span>
                            </label>
                            {#if item.typeFixed}
                                <span class="cr-redlinks__type">{t.crTypes[item.targetType]}</span>
                            {:else}
                                <select class="dropdown cr-redlinks__select" value={chosenTypes.get(key) ?? item.targetType} disabled={submitting}
                                    aria-label={ctx.i18n.format('workbench.redlinks.typeAria', { name: item.title })}
                                    onchange={(event) => chosenTypes.set(key, event.currentTarget.value as CRType)} onkeydown={handleKeydown}>
                                    {#each CR_TYPES as type (type)}<option value={type}>{t.crTypes[type]}</option>{/each}
                                </select>
                            {/if}
                        </li>
                    {/each}
                </ul>
                {#if candidates.length > visible.length}
                    <p class="cr-section-hint">{ctx.i18n.format('workbench.redlinks.more', { count: candidates.length - visible.length })}</p>
                {/if}
                {#if unavailable}<p class="cr-section-hint">{text.unavailable}</p>{/if}
                <div class="cr-redlinks__actions">
                    <Button variant="primary" size="sm" loading={submitting} disabled={!canSubmit} onclick={() => void submit()}>{ctx.i18n.format('expand.confirm', { count: chosen.length })}</Button>
                </div>
            {/if}
        </InlinePanel>
    </div>
{/if}

<style>
    .cr-redlinks { min-width: 0; margin-top: var(--cr-space-3); }
    .cr-redlinks__toggle { display: flex; align-items: center; justify-content: flex-start; gap: var(--cr-space-1); width: 100%; height: auto; min-height: 28px; padding: 0; border: 0; border-radius: var(--cr-field-radius); box-shadow: none; background: none; color: var(--cr-text-muted); font-size: var(--cr-font-sm); text-align: left; cursor: pointer; }
    .cr-redlinks__toggle:hover { color: var(--cr-text-normal); }
    .cr-redlinks__count { margin-left: auto; font-size: var(--cr-font-xs); font-variant-numeric: tabular-nums; }
    .cr-redlinks__bar { display: flex; gap: var(--cr-space-2); margin: var(--cr-space-2) 0 var(--cr-space-1); }
    .cr-redlinks__list { max-height: 320px; margin: 0 0 var(--cr-space-2); padding: 0 0 var(--cr-space-1); border-bottom: 1px solid var(--cr-border); overflow-y: auto; overscroll-behavior: contain; list-style: none; }
    .cr-redlinks__item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: var(--cr-space-2); margin: 0; padding: var(--cr-space-1h) var(--cr-space-2); border-radius: var(--cr-radius-sm); }
    .cr-redlinks__item:hover { background: var(--cr-bg-hover); }
    .cr-redlinks__item input { margin: 3px 0 0; }
    .cr-redlinks__item label { display: flex; flex-direction: column; gap: var(--cr-space-half); min-width: 0; cursor: pointer; }
    .cr-redlinks__name { color: var(--cr-text-normal); font-size: var(--cr-font-sm); line-height: var(--cr-line-height-body); overflow-wrap: anywhere; }
    .cr-redlinks__meta { color: var(--cr-text-muted); font-size: var(--cr-font-xs); overflow-wrap: anywhere; }
    .cr-redlinks__type { color: var(--cr-text-muted); font-size: var(--cr-font-xs); line-height: 20px; }
    .cr-redlinks__select { height: 24px; font-size: var(--cr-font-xs); }
    .cr-redlinks__actions { display: flex; justify-content: flex-end; margin-top: var(--cr-space-3); }
</style>
