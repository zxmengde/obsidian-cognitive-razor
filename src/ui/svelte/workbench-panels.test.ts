import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { build } from "esbuild";
import sveltePlugin from "esbuild-svelte";
import sveltePreprocess from "svelte-preprocess";
import { compile } from "svelte/compiler";
import { generateFrontmatter, generateMarkdownContent } from "../../core/frontmatter-utils";
import { I18n } from "../../core/i18n";
import type { RedlinkCandidate } from "../../core/redlink-scanner";
import { DEFAULT_SETTINGS } from "../../data/settings-store";

let ui: {
  mount: (component: unknown, options: { target: HTMLElement; props: Record<string, unknown> }) => object;
  unmount: (instance: object) => Promise<void>;
  flushSync: () => void;
  Host: unknown;
  noticeMessages: Array<{ message: string }>;
};

beforeAll(async () => {
  Object.defineProperty(HTMLElement.prototype, "empty", { configurable: true, value() { this.replaceChildren(); } });
  const result = await build({
    stdin: { contents: 'export { mount, unmount, flushSync } from "svelte"; export { noticeMessages } from "obsidian"; export { default as Host } from "test-host";', resolveDir: process.cwd() },
    bundle: true, write: false, format: "iife", globalName: "WorkbenchPanelsUI",
    conditions: ["svelte", "browser"], mainFields: ["svelte", "browser", "module", "main"],
    alias: { obsidian: "./__mocks__/obsidian.ts", "@": "./src" },
    plugins: [{ name: "test-host", setup(builder) {
      builder.onResolve({ filter: /^test-host$/ }, ({ path }) => ({ path, namespace: "test" }));
      builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ resolveDir: process.cwd(), contents: compile(
        '<script>import Redlinks from "./src/ui/svelte/workbench/RedlinksPanel.svelte"; import Note from "./src/ui/svelte/workbench/CurrentNoteSection.svelte"; import { setWorkbenchContext } from "./src/ui/bridge/context"; let { context, activeFile = null } = $props(); setWorkbenchContext(context); export function setActiveFile(file) { activeFile = file; }</script><div class="cr-workbench-root cr-scope"><input class="outside" /><Redlinks /><Note {activeFile} /></div>',
        { filename: "PanelsHost.svelte", css: "injected" },
      ).js.code }));
    } }, sveltePlugin({ preprocess: sveltePreprocess(), compilerOptions: { css: "injected" } })],
  });
  ui = new Function(`${result.outputFiles[0].text}; return WorkbenchPanelsUI;`)();
});
afterAll(() => { Reflect.deleteProperty(HTMLElement.prototype, "empty"); });
beforeEach(() => { ui.noticeMessages.length = 0; });

const i18n = new I18n();
const product = i18n.messages.workbench.product;
const redlink = (title: string, references: number, extra: Partial<RedlinkCandidate> = {}): RedlinkCandidate => ({
  title, name: { chinese: title, english: "" }, targetType: "domain", typeFixed: true,
  linkedPath: `C-知识库/1-领域/${title}.md`, references, sources: ["甲.md"], ...extra,
});

function mountHost(options: { candidates?: RedlinkCandidate[]; settings?: object; verify?: object; create?: ReturnType<typeof vi.fn> } = {}) {
  let candidates = options.candidates ?? [];
  const metadataListeners = new Map<string, () => void>();
  const create = options.create ?? vi.fn(async (items: RedlinkCandidate[]) => ({ ok: true, value: { started: items.length, failed: [] } }));
  const scan = vi.fn(() => candidates);
  const note = generateMarkdownContent(generateFrontmatter({ cruid: "n", type: "entity", name: "合成" }), "正文");
  const target = document.body.appendChild(document.createElement("div"));
  const instance = ui.mount(ui.Host, { target, props: { activeFile: { path: "A.md", basename: "A", extension: "md" }, context: {
    i18n,
    app: {
      metadataCache: { on: (name: string, listener: () => void) => { metadataListeners.set(name, listener); return {}; }, offref() {}, getFileCache: () => null },
      vault: { on: () => ({}), offref() {}, cachedRead: async () => note },
    },
    application: { redlinks: { scan, create }, verify: options.verify ?? {} },
    settingsApplication: { getSettings: () => options.settings ?? {}, subscribeSettings: () => () => undefined },
  } } }) as { setActiveFile(file: unknown): void };
  ui.flushSync();
  const button = (label: string) => Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.trim() === label)!;
  return {
    target, instance, create, scan, button,
    toggle: () => target.querySelector<HTMLButtonElement>(".cr-redlinks__toggle"),
    setCandidates: (next: RedlinkCandidate[]) => { candidates = next; },
    resolved: () => metadataListeners.get("resolved")!(),
    settle: async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); ui.flushSync(); },
    destroy: async () => { await ui.unmount(instance); target.remove(); },
  };
}

const press = (element: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  element.dispatchEvent(event);
  ui.flushSync();
  return event;
};
const check = (box: HTMLInputElement, value = true) => { box.checked = value; box.dispatchEvent(new Event("change", { bubbles: true })); ui.flushSync(); };

describe("redlinks panel", () => {
  it("takes no space without redlinks and appears after links are re-resolved", async () => {
    vi.useFakeTimers();
    const f = mountHost();
    try {
      expect(f.target.querySelector(".cr-redlinks")).toBeNull();
      f.setCandidates([redlink("光学", 2)]);
      f.resolved(); f.resolved();
      vi.advanceTimersByTime(500); ui.flushSync();
      expect(f.scan).toHaveBeenCalledTimes(2);
      expect(f.toggle()?.textContent).toMatch(/待建红链\s*1/);
      expect(f.target.querySelector(".cr-redlinks__list")).toBeNull();
    } finally { vi.useRealTimers(); await f.destroy(); }
  });

  it("selects, retypes and creates in one batch, starting from an empty selection", async () => {
    const f = mountHost({ candidates: [
      redlink("光学", 3, { sources: ["目录/甲.md", "乙.md", "丙.md"] }),
      redlink("电子", 1, { targetType: "entity", typeFixed: false, linkedPath: undefined }),
    ] });
    try {
      f.toggle()!.click(); ui.flushSync();
      const boxes = () => Array.from(f.target.querySelectorAll<HTMLInputElement>(".cr-redlinks__item input"));
      expect(boxes().map((box) => box.checked)).toEqual([false, false]);
      expect(f.button("创建已选（0）").disabled).toBe(true);
      expect(f.target.textContent).toContain("3 次引用 · 来自 甲、乙 等 3 篇");
      // 目录已确定类型的不给选择框，推断的才给。
      const selects = f.target.querySelectorAll<HTMLSelectElement>(".cr-redlinks__select");
      expect(selects).toHaveLength(1);
      expect(selects[0].value).toBe("entity");
      selects[0].value = "mechanism"; selects[0].dispatchEvent(new Event("change", { bubbles: true })); ui.flushSync();

      f.button("全选").click(); ui.flushSync();
      expect(boxes().every((box) => box.checked)).toBe(true);
      f.button("全不选").click(); ui.flushSync();
      expect(boxes().some((box) => box.checked)).toBe(false);
      check(boxes()[0]); check(boxes()[1]);
      f.setCandidates([]);
      f.button("创建已选（2）").click(); await f.settle();
      expect(f.create).toHaveBeenCalledOnce();
      expect(f.create.mock.calls[0][0].map((item: RedlinkCandidate) => [item.title, item.targetType])).toEqual([["光学", "domain"], ["电子", "mechanism"]]);
      expect(ui.noticeMessages.map((notice) => notice.message)).toEqual(["已启动 2 个创建任务"]);
      expect(f.target.textContent).toContain(i18n.messages.workbench.redlinks.empty);
    } finally { await f.destroy(); }
  });

  it("submits with Ctrl+Enter once and keeps failed rows selected", async () => {
    let release!: (value: unknown) => void;
    const create = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const f = mountHost({ candidates: [redlink("光学", 2), redlink("声学", 1)], create });
    try {
      f.toggle()!.click(); ui.flushSync();
      f.button("全选").click(); ui.flushSync();
      const box = f.target.querySelector<HTMLInputElement>(".cr-redlinks__item input")!;
      press(box, "Enter"); expect(create).not.toHaveBeenCalled();
      press(box, "Enter", { ctrlKey: true }); press(box, "Enter", { ctrlKey: true });
      expect(create).toHaveBeenCalledOnce();
      expect(box.disabled).toBe(true);
      f.setCandidates([redlink("声学", 1)]);
      release({ ok: true, value: { started: 1, failed: [{ name: "声学", message: "internal" }] } });
      await f.settle();
      expect(ui.noticeMessages[0].message).toBe("已启动 1 个任务，1 个未能启动\n声学");
      expect(f.button("创建已选（1）").disabled).toBe(false);
    } finally { await f.destroy(); }
  });

  it("limits the list to the most referenced and explains missing models", async () => {
    const f = mountHost({ settings: structuredClone(DEFAULT_SETTINGS), candidates: Array.from({ length: 60 }, (_, index) => redlink(`节点${index}`, 60 - index)) });
    try {
      f.toggle()!.click(); ui.flushSync();
      expect(f.target.querySelectorAll(".cr-redlinks__item")).toHaveLength(50);
      expect(f.target.textContent).toContain("另有 10 个");
      f.button("全选").click(); ui.flushSync();
      expect(f.button("创建已选（50）").disabled).toBe(true);
      expect(f.target.textContent).toContain(i18n.messages.workbench.redlinks.unavailable);
    } finally { await f.destroy(); }
  });

  it("closes on Escape from inside, returns focus, and ignores Escape typed in another pane", async () => {
    const f = mountHost({ candidates: [redlink("光学", 1)] });
    const editor = document.body.appendChild(document.createElement("textarea"));
    try {
      const toggle = f.toggle()!;
      toggle.click(); ui.flushSync();
      expect(press(editor, "Escape").defaultPrevented).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const box = f.target.querySelector<HTMLInputElement>(".cr-redlinks__item input")!;
      box.focus();
      expect(press(box, "Escape").defaultPrevented).toBe(true);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggle);
    } finally { editor.remove(); await f.destroy(); }
  });
});

describe("revise panel", () => {
  const plan = {
    mode: "revise", filePath: "A.md", snapshot: "", issues: [], providerId: "p", model: "m", elapsedMs: 1000,
    patches: [{ id: "p1", issueIndex: 1, issueLine: -1, issueTitle: "补充条件", action: "replace", target: "旧句", replacement: "新句", reason: "补充适用条件", status: "ready", lineNumber: 3 }],
  };
  const open = async (f: ReturnType<typeof mountHost>, text?: string) => {
    f.button(product.reviseTitle).click(); ui.flushSync();
    const input = f.target.querySelector<HTMLTextAreaElement>(".cr-revise-input")!;
    if (text !== undefined) { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); ui.flushSync(); }
    return input;
  };

  it("focuses the input, keeps a draft per note, and opens one panel at a time", async () => {
    const f = mountHost();
    try {
      await f.settle();
      const input = await open(f, "补充条件");
      expect(document.activeElement).toBe(input);
      f.instance.setActiveFile({ path: "B.md", basename: "B", extension: "md" }); ui.flushSync(); await f.settle();
      expect(f.target.querySelector(".cr-revise-input")).toBeNull();
      expect((await open(f)).value).toBe("");
      f.instance.setActiveFile({ path: "A.md", basename: "A", extension: "md" }); ui.flushSync(); await f.settle();
      expect((await open(f)).value).toBe("补充条件");
      expect(f.target.querySelectorAll('.cr-note-action[aria-expanded="true"]')).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it("reviews with the keyboard: Escape closes only the dialog, Ctrl+Enter applies", async () => {
    const generateRevision = vi.fn(async () => ({ ok: true, value: plan }));
    const applyFix = vi.fn(async (): Promise<unknown> => ({ ok: true, value: { appliedCount: 1, resolvedCount: 0 } }));
    applyFix.mockResolvedValueOnce({ ok: false, error: { code: "E320_TASK_CONFLICT", message: "changed" } });
    const f = mountHost({ verify: { generateRevision, applyFix } });
    try {
      await f.settle();
      const input = await open(f, "补充条件");
      press(input, "Enter", { ctrlKey: true, isComposing: true });
      expect(generateRevision).not.toHaveBeenCalled();
      press(input, "Enter", { ctrlKey: true }); await f.settle();
      expect(generateRevision).toHaveBeenCalledWith("A.md", "补充条件", expect.any(AbortSignal));
      const dialog = () => document.body.querySelector<HTMLElement>(".cr-modal-dialog");
      expect(dialog()?.textContent).toContain("补充适用条件");
      expect(dialog()?.querySelector("del")?.textContent).toContain("旧句");

      press(dialog()!, "Escape");
      expect(dialog()).toBeNull();
      expect(f.target.querySelector<HTMLTextAreaElement>(".cr-revise-input")?.value).toBe("补充条件");

      press(input, "Enter", { metaKey: true }); await f.settle();
      press(dialog()!, "Enter", { ctrlKey: true }); await f.settle();
      expect(applyFix).toHaveBeenLastCalledWith(plan, ["p1"]);
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(i18n.messages.workbench.verifyIssues.fixConflict);

      press(dialog()!, "Enter", { ctrlKey: true }); await f.settle();
      expect(dialog()).toBeNull();
      expect(f.target.querySelector(".cr-revise-input")).toBeNull();
      expect(ui.noticeMessages.at(-1)?.message).toBe("A.md：已应用 1 处修订。");
      expect((await open(f)).value).toBe("");
    } finally { await f.destroy(); }
  });
});
