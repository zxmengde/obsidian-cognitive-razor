import type { App, TFile } from "obsidian";
import { describe, expect, it } from "vitest";
import { collectAncestorIds } from "./concept-hierarchy";

/** 以节点名同时充当 cruid、文件名和链接目标。 */
function ancestorsOf(parents: Record<string, unknown>, nodeId: string): string[] {
  const files = new Map(Object.keys(parents).map((name) => [name, { path: `${name}.md`, basename: name } as TFile]));
  const app = {
    metadataCache: {
      getFileCache: (file: TFile) => ({ frontmatter: { parents: parents[file.basename] } }),
      getFirstLinkpathDest: (target: string) => files.get(target) ?? null,
    },
  } as unknown as App;
  return [...collectAncestorIds(app, {
    getFile: (id) => files.get(id) ?? null,
    getCruidByPath: (path) => path.replace(/\.md$/, ""),
  }, nodeId)].sort();
}

describe("collectAncestorIds", () => {
  it("walks every parent level, through aliases and multiple parents", () => {
    const parents = { 科学: [], 哲学: [], 科学哲学: ["[[科学|Science]]", "[[哲学]]"], 科学实在论: ["[[科学哲学]]"] };
    expect(ancestorsOf(parents, "科学实在论")).toEqual(["科学", "科学哲学", "哲学"].sort());
    expect(ancestorsOf(parents, "科学")).toEqual([]);
  });

  it("ignores missing notes and stops on parent cycles without listing the node itself", () => {
    expect(ancestorsOf({ a: ["[[b]]", "[[未建]]", 3], b: "[[a]]" }, "a")).toEqual(["b"]);
    expect(ancestorsOf({ a: undefined }, "a")).toEqual([]);
    expect(ancestorsOf({}, "gone")).toEqual([]);
  });
});
