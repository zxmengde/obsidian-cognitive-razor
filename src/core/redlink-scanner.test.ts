import { describe, expect, it, vi } from "vitest";
import { err, ok, type ConfirmedConcept, type DirectoryScheme, type Result } from "../types";
import { createRedlinkNotes, scanRedlinks, splitStandardName } from "./redlink-scanner";

const scheme: DirectoryScheme = {
  domain: "C-知识库/1-领域",
  issue: "C-知识库/2-议题",
  theory: "C-知识库/3-理论",
  entity: "C-知识库/4-实体",
  mechanism: "C-知识库/5-机制",
};
const scan = (unresolvedLinks: Record<string, Record<string, number>>, existing: string[] = [], directoryScheme = scheme) =>
  scanRedlinks({ unresolvedLinks, directoryScheme, fileExists: (path) => existing.includes(path) });

describe("splitStandardName", () => {
  it("splits the trailing English name and rejects other bracket uses", () => {
    expect(splitStandardName("光学 (Optics)")).toEqual({ chinese: "光学", english: "Optics" });
    expect(splitStandardName("光学（Optics）")).toEqual({ chinese: "光学", english: "Optics" });
    expect(splitStandardName("量子力学 (形式) (Quantum mechanics (QM))")).toEqual({ chinese: "量子力学 (形式)", english: "Quantum mechanics (QM)" });
    for (const title of ["光学", "光学 (物理)", "Optics (light)", "光学 (2024)", "(Optics)", "光学 Optics)"]) {
      expect(splitStandardName(title), title).toBeNull();
    }
  });
});

describe("scanRedlinks", () => {
  it("derives type and names from the directory and ranks by reference count", () => {
    const result = scan({
      "a.md": { "C-知识库/1-领域/光学 (Optics)": 1, "C-知识库/5-机制/衍射 (Diffraction)": 2 },
      "b.md": { "C-知识库/1-领域/光学 (Optics).md": 3, "C-知识库/2-议题/波粒之争": 1 },
      "c.md": { "C-知识库/4-实体/子目录/Photon": 1 },
    });
    expect(result.map(({ title, targetType, typeFixed, linkedPath, references, sources }) => ({ title, targetType, typeFixed, linkedPath, references, sources }))).toEqual([
      { title: "光学 (Optics)", targetType: "domain", typeFixed: true, linkedPath: "C-知识库/1-领域/光学 (Optics).md", references: 4, sources: ["b.md", "a.md"] },
      { title: "衍射 (Diffraction)", targetType: "mechanism", typeFixed: true, linkedPath: "C-知识库/5-机制/衍射 (Diffraction).md", references: 2, sources: ["a.md"] },
      { title: "Photon", targetType: "entity", typeFixed: true, linkedPath: "C-知识库/4-实体/子目录/Photon.md", references: 1, sources: ["c.md"] },
      { title: "波粒之争", targetType: "issue", typeFixed: true, linkedPath: "C-知识库/2-议题/波粒之争.md", references: 1, sources: ["b.md"] },
    ]);
    expect(result.map((item) => item.name)).toEqual([
      { chinese: "光学", english: "Optics" }, { chinese: "衍射", english: "Diffraction" },
      { chinese: "", english: "Photon" }, { chinese: "波粒之争", english: "" },
    ]);
  });

  it("infers an adjustable type for bare standard names", () => {
    const result = scan({ "a.md": {
      "光学 (Optics)": 1, "分子轨道理论 (Molecular orbital theory)": 1, "霍尔效应 (Hall effect)": 1,
      "测量问题 (Measurement problem)": 1, "电子 (Electron)": 1, "随手记": 5, "Untitled": 5,
    } });
    expect(Object.fromEntries(result.map((item) => [item.name.chinese, item.targetType]))).toEqual({
      光学: "domain", 分子轨道理论: "theory", 霍尔效应: "mechanism", 测量问题: "issue", 电子: "entity",
    });
    expect(result.every((item) => !item.typeFixed && item.linkedPath === undefined)).toBe(true);
  });

  it("merges bare, partial-path and differently cased links to the same note", () => {
    const result = scan({
      "a.md": { "C-知识库/1-领域/光学 (Optics)": 1, "1-领域/光学 (Optics)": 1 },
      "b.md": { "光学 (Optics)#定义": 2, "C-知识库/1-领域/光学 (optics)": 1 },
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ targetType: "domain", typeFixed: true, references: 5, sources: ["b.md", "a.md"] });
  });

  it("skips existing notes, attachments, templates, hidden and illegal paths", () => {
    expect(scan({ "a.md": {
      "C-知识库/1-领域/光学 (Optics)": 1,
      "电子 (Electron)": 1,
      "C-知识库/1-领域/示意图.png": 1,
      "C-知识库/1-领域/{{title}}": 1,
      "C-知识库/1-领域/a:b": 1,
      "C-知识库/1-领域/../外部": 1,
      "C-知识库/1-领域/": 1,
      "C-知识库/1-领域/.隐藏": 1,
      "C-知识库/1-领域/句点.": 1,
      "其他目录/声学 (Acoustics)": 1,
      "D-习题库/声学 (Acoustics)": 1,
      "#定义": 1,
      "": 1,
    } }, ["C-知识库/1-领域/光学 (Optics).md", "C-知识库/4-实体/电子 (Electron).md"])).toEqual([]);
  });

  it("uses the deepest directory and keeps the type open when directories are shared", () => {
    const nested = { ...scheme, domain: "知识", entity: "知识/实体", mechanism: "知识/实体" };
    const [photon, optics] = scan({ "a.md": { "知识/实体/光电效应": 2, "知识/光学": 1 } }, [], nested);
    expect(photon).toMatchObject({ targetType: "mechanism", typeFixed: false, linkedPath: "知识/实体/光电效应.md" });
    expect(optics).toMatchObject({ targetType: "domain", typeFixed: true });
  });
});

describe("createRedlinkNotes", () => {
  const candidates = scan({ "a.md": { "C-知识库/1-领域/光学 (Optics)": 3, "电子 (Electron)": 2, "声学 (Acoustics)": 1 } });
  const confirmMock = (impl: (concept: ConfirmedConcept) => Result<string>) =>
    vi.fn(async (concept: ConfirmedConcept, _options: { targetPathOverride: string }) => impl(concept));

  it("creates each note at the path its links already point to and honours a changed type", async () => {
    const confirm = confirmMock(() => ok("workflow"));
    const chosen = candidates.map((item) => item.name.chinese === "电子" ? { ...item, targetType: "mechanism" as const } : item);
    expect(await createRedlinkNotes(chosen, scheme, confirm)).toEqual(ok({ started: 3, failed: [] }));
    expect(confirm.mock.calls.map(([concept, options]) => [concept.type, concept.name, concept.source, options.targetPathOverride])).toEqual([
      ["domain", { chinese: "光学", english: "Optics" }, "redlink", "C-知识库/1-领域/光学 (Optics).md"],
      ["mechanism", { chinese: "电子", english: "Electron" }, "redlink", "C-知识库/5-机制/电子 (Electron).md"],
      ["domain", { chinese: "声学", english: "Acoustics" }, "redlink", "C-知识库/1-领域/声学 (Acoustics).md"],
    ]);
  });

  it("continues past a single conflict and reports it", async () => {
    const confirm = confirmMock((concept) => concept.name.chinese === "电子" ? err("E320_TASK_CONFLICT", "已存在") : ok("workflow"));
    expect(await createRedlinkNotes(candidates, scheme, confirm)).toEqual(ok({ started: 2, failed: [{ name: "电子 (Electron)", message: "已存在" }] }));
  });

  it("stops at a configuration error instead of repeating it for every note", async () => {
    const confirm = confirmMock(() => err("E401_PROVIDER_NOT_CONFIGURED", "请先配置服务"));
    const result = await createRedlinkNotes(candidates, scheme, confirm);
    expect(result).toMatchObject({ ok: false, error: { code: "E401_PROVIDER_NOT_CONFIGURED" } });
    if (!result.ok) expect((result.error.details as { failed: unknown[] }).failed).toHaveLength(3);
    expect(confirm).toHaveBeenCalledOnce();
    expect(await createRedlinkNotes([], scheme, confirm)).toMatchObject({ ok: false });
  });
});
