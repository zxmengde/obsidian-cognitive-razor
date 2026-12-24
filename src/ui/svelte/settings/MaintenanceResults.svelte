<!--
  维护页的结果区：重建结论、各项维护反馈、缺失向量与向量文件检查结果。
  原生设置行只放操作按钮；需要列表和二次操作的结果集中在这里，由同一控制器驱动。
-->
<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import type { I18n } from '../../../core/i18n';
    import type { SettingsApplication } from '../../../app/settings-application';
    import type { MaintenanceController, MaintenanceState } from '../../settings/maintenance-controller';
    import InlineAlert from '../../components/InlineAlert.svelte';
    import Icon from '../../components/Icon.svelte';

    let { controller: controllerProp, settingsApplication: applicationProp, i18n: i18nProp, onCleanupRequest }: {
        controller: MaintenanceController;
        settingsApplication: SettingsApplication;
        i18n: I18n;
        /** 清理多余向量文件前须经原生确认框。 */
        onCleanupRequest: () => void;
    } = $props();

    // 组件只挂载一次，属性在生命周期内不变；untrack 表明这是有意的单次读取。
    const { controller, settingsApplication, i18n } = untrack(() => ({ controller: controllerProp, settingsApplication: applicationProp, i18n: i18nProp }));
    const detailsToggleLabels = { expand: i18n.t('common.details.expand'), collapse: i18n.t('common.details.collapse') };
    let view = $state<MaintenanceState>(controller.getState());
    let rebuildState = $state(settingsApplication.getSemanticIndexRebuildState());
    let running = $state(controller.isRunning());
    const refreshRunning = () => { running = controller.isRunning(); };
    const unsubscribers = [
        controller.subscribe(value => { view = value; refreshRunning(); }),
        settingsApplication.subscribeSemanticIndexRebuildState(value => { rebuildState = value; refreshRunning(); }),
        settingsApplication.subscribeSaveState(refreshRunning),
    ];
    onDestroy(() => { for (const unsubscribe of unsubscribers) unsubscribe(); });
</script>

<!-- 与上方原生设置行同一排法：左侧文字、右侧按钮，字号、颜色和按钮外观都沿用宿主。 -->
{#snippet resultRow(text: string, action?: { label: string; busy: boolean; run: () => void })}
    <div class="cr-maintenance-row">
        <div class="setting-item-info"><div class="setting-item-name" role="status">{text}</div></div>
        {#if action}
            <button type="button" disabled={running} aria-busy={action.busy ? 'true' : undefined} onclick={action.run}>{action.busy ? i18n.t('settings.native.working') : action.label}</button>
        {/if}
    </div>
{/snippet}

<div class="cr-maintenance-results">
    {#if rebuildState.status === 'completed' && rebuildState.summary}
        <InlineAlert level="success" message={i18n.format('settings.advanced.semanticIndexing.rebuildComplete', { indexed: rebuildState.summary.indexed, reused: rebuildState.summary.reused })} {detailsToggleLabels} />
    {:else if rebuildState.status === 'partial' && rebuildState.summary}
        <InlineAlert
            level="warning"
            message={rebuildState.summary.duplicateRefreshFailed
                ? i18n.format('settings.advanced.semanticIndexing.rebuildDuplicateFailed', { indexed: rebuildState.summary.indexed })
                : i18n.format('settings.advanced.semanticIndexing.rebuildPartial', { indexed: rebuildState.summary.indexed, skipped: rebuildState.summary.skipped })}
            {detailsToggleLabels}
        />
    {:else if rebuildState.status === 'cancelled'}
        <InlineAlert level="info" message={i18n.t('settings.advanced.semanticIndexing.rebuildCancelled')} {detailsToggleLabels} />
    {:else if rebuildState.status === 'failed'}
        <InlineAlert level="error" message={i18n.t('settings.advanced.semanticIndexing.rebuildFailed')} {detailsToggleLabels} />
    {/if}
    {#each [view.duplicateRebuildFeedback, view.missingEmbedFeedback, view.vectorCleanupFeedback] as feedback, index (index)}
        {#if feedback}<InlineAlert level={feedback.level} message={feedback.message} {detailsToggleLabels} />{/if}
    {/each}

    {#if view.indexStatus}
        <div class="cr-maintenance-block">
            {@render resultRow(
                i18n.format('settings.advanced.semanticIndexing.counts', { eligible: view.indexStatus.eligible, indexed: view.indexStatus.indexed, missing: view.indexStatus.missing }),
                view.indexStatus.missing > 0 ? { label: i18n.t('settings.advanced.semanticIndexing.embedMissing'), busy: view.missingEmbedRunning, run: () => void controller.embedMissing() } : undefined,
            )}
            {#if view.indexStatus.missing > 0}
                <details class="cr-maintenance-details"><summary><Icon name="chevron-right" className="cr-disclosure" />{i18n.t('settings.redesign.missingDetails')}</summary>
                    <ul class="cr-maintenance-list">
                        {#each view.indexStatus.missingNotes as note (note.cruid)}
                            <li class="cr-maintenance-row">
                                <div class="setting-item-info">
                                    <div class="setting-item-name">{note.name}</div>
                                    <div class="setting-item-description">{note.path} · {i18n.t(`crTypes.${note.type}`)} · {note.status}</div>
                                </div>
                                <button type="button" disabled={running} aria-label={`${i18n.t('settings.advanced.semanticIndexing.embedOne')} ${note.name}`} onclick={() => void controller.embedOne(note.cruid)}>{i18n.t('settings.advanced.semanticIndexing.embedOne')}</button>
                            </li>
                        {/each}
                    </ul>
                </details>
            {/if}
        </div>
    {/if}

    {#if view.vectorReport}
        {@const report = view.vectorReport}
        <div class="cr-maintenance-block">
            {@render resultRow(i18n.format('settings.advanced.semanticIndexing.vectorCounts', {
                indexedEntries: report.indexedEntries,
                physicalFiles: report.physicalFiles,
                orphaned: report.orphanFiles.length,
                missing: report.missingEntries.length,
                stale: report.staleEntries.length,
                invalid: report.invalidEntries.length,
            }), report.orphanFiles.length > 0 ? { label: i18n.t('settings.advanced.semanticIndexing.cleanupVectorFiles'), busy: view.vectorCleanupRunning, run: onCleanupRequest } : undefined)}
            {#if report.orphanFiles.length > 0}
                <details class="cr-maintenance-details"><summary><Icon name="chevron-right" className="cr-disclosure" />{i18n.t('settings.redesign.orphanDetails')}</summary>
                    <ul class="cr-maintenance-list">{#each report.orphanFiles as file (file.path)}<li>{file.path}</li>{/each}</ul>
                </details>
            {/if}
            {#each [
                { key: 'missingEntries', entries: report.missingEntries },
                { key: 'staleEntries', entries: report.staleEntries },
                { key: 'invalidEntries', entries: report.invalidEntries },
            ] as group (group.key)}
                {#if group.entries.length > 0}
                    <details class="cr-maintenance-details"><summary><Icon name="chevron-right" className="cr-disclosure" />{i18n.t(`settings.advanced.semanticIndexing.${group.key}`)}</summary>
                        <ul class="cr-maintenance-list">{#each group.entries as entry (`${entry.type}/${entry.uid}`)}<li>{entry.type}/{entry.uid}</li>{/each}</ul>
                    </details>
                {/if}
            {/each}
        </div>
    {/if}
</div>

<style>
    .cr-maintenance-results { display: flex; flex-direction: column; gap: var(--cr-space-3); width: 100%; min-width: 0; }
    .cr-maintenance-block { display: flex; flex-direction: column; gap: var(--cr-space-2); overflow-wrap: anywhere; }
    .cr-maintenance-block + .cr-maintenance-block { padding-top: var(--cr-space-3); border-top: 1px solid var(--cr-border); }
    .cr-maintenance-row { display: flex; align-items: center; gap: var(--cr-space-4); }
    .cr-maintenance-row > :global(.setting-item-info) { flex: 1; min-width: 0; margin: 0; }
    .cr-maintenance-row > button { flex-shrink: 0; }
    .cr-maintenance-details { color: var(--cr-text-muted); font-size: var(--cr-font-xs); }
    .cr-maintenance-details summary { display: inline-flex; align-items: center; gap: var(--cr-space-1); cursor: pointer; list-style: none; }
    .cr-maintenance-details summary::-webkit-details-marker { display: none; }
    .cr-maintenance-details summary:hover { color: var(--cr-text-normal); }
    .cr-maintenance-details summary :global(.cr-disclosure) { transition: transform 0.15s ease; }
    .cr-maintenance-details[open] > summary :global(.cr-disclosure) { transform: rotate(90deg); }
    .cr-maintenance-list { margin: var(--cr-space-2) 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--cr-space-2); }
    .cr-maintenance-list .cr-maintenance-row { padding-top: var(--cr-space-2); border-top: 1px solid var(--cr-border); }
</style>
