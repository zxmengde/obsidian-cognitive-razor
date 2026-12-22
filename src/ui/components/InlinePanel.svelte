<!--
  InlinePanel.svelte — 内联展开面板

  展开时内容按自身高度铺开，不设上限；prefers-reduced-motion 时取消过渡。
  Escape 收起：焦点在本面板或工作台空白处才响应，弹窗打开时交给弹窗。
  收起时若焦点还在面板内，交还给 aria-controls 指向本面板的开关按钮。
-->
<script lang="ts">
    import type { Snippet } from 'svelte';

    let {
        expanded = false,
        id = undefined,
        label = undefined,
        onclose = undefined,
        children,
    }: {
        expanded: boolean;
        id?: string | undefined;
        label?: string | undefined;
        onclose?: (() => void) | undefined;
        children?: Snippet;
    } = $props();

    let panelEl = $state<HTMLDivElement | undefined>(undefined);

    function ownsEscape(target: EventTarget | null, panel: HTMLElement): boolean {
        const body = panel.ownerDocument.body;
        if (panel.ownerDocument.querySelector('[aria-modal="true"]')) return false;
        if (!target || !('closest' in target) || target === body) return true;
        const element = target as Element;
        if (panel.contains(element)) return true;
        return element.closest('.cr-workbench-root') !== null && element.closest('.cr-inline-panel') === null;
    }

    // 工作台可能位于独立窗口，监听面板所在的窗口而不是主窗口。
    $effect(() => {
        const panel = panelEl;
        const ownerWindow = panel?.ownerDocument.defaultView;
        if (!expanded || !panel || !ownerWindow) return;
        const handleKeydown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !ownsEscape(event.target, panel)) return;
            event.preventDefault();
            onclose?.();
        };
        ownerWindow.addEventListener('keydown', handleKeydown);
        return () => ownerWindow.removeEventListener('keydown', handleKeydown);
    });

    // 在内容移除之前执行，此时还能知道焦点是否在面板内。
    $effect.pre(() => {
        if (expanded || !id || !panelEl) return;
        const ownerDocument = panelEl.ownerDocument;
        if (panelEl.contains(ownerDocument.activeElement)) {
            ownerDocument.querySelector<HTMLElement>(`[aria-controls="${id}"]`)?.focus();
        }
    });
</script>

<div
    bind:this={panelEl}
    {id}
    class="cr-inline-panel"
    class:cr-inline-panel--expanded={expanded}
    role="group"
    aria-label={label}
>
    {#if expanded && children}
        <div class="cr-inline-panel__inner">
            {@render children()}
        </div>
    {/if}
</div>

<style>
    .cr-inline-panel {
        display: grid;
        grid-template-rows: 0fr;
        opacity: 0;
        transition: grid-template-rows 0.2s ease-out, opacity 0.2s ease-out;
    }

    .cr-inline-panel--expanded {
        grid-template-rows: 1fr;
        opacity: 1;
    }

    /* clip 而非 hidden：边缘控件的焦点环要留出显示空间。 */
    .cr-inline-panel__inner {
        min-width: 0;
        min-height: 0;
        overflow: clip;
        overflow-clip-margin: var(--cr-space-1);
        padding: var(--cr-space-3) 0;
    }

    /* 减弱动效 */
    @media (prefers-reduced-motion: reduce) {
        .cr-inline-panel {
            transition: none;
        }
    }
</style>
