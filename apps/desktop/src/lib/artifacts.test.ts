import { describe, expect, it } from "vitest";
import { artType, artifactRowShortcut, ownsArtifactRename, extOf, filterByTypes, renamedPath, searchArtifacts, sortArtifacts, typeCounts, validateName, withRenamed, withoutPath } from "./artifacts.js";
import type { ArtifactInfo } from "./types.js";

const a = (name: string, size = 1, modifiedAt = 1, dir = "out/"): ArtifactInfo => ({ path: dir + name, name, kind: "other", size, modifiedAt });
const list = [a("deck.pptx", 500, 3), a("Report.PDF", 100, 5), a("notes.md", 5, 1), a("app.ts", 50, 4), a("pic.PNG", 900, 2), a("data.bin", 7, 6), a("plan.docx", 20, 7), a("sheet.xlsx", 30, 8)];

describe("artifacts", () => {
  it("leaves Delete and F2 to the rename input but keeps them for files", () => {
    expect(artifactRowShortcut("Delete", true)).toBeNull();
    expect(artifactRowShortcut("Delete", false, { tagName: "INPUT", isContentEditable: false })).toBeNull();
    expect(artifactRowShortcut("F2", true)).toBeNull();
    expect(artifactRowShortcut("Delete", false)).toBe("delete");
    expect(artifactRowShortcut("F2", false)).toBe("rename");
  });
  it("ignores stale rename receipts after Escape, a different editor, or workspace change", () => {
    const original = Symbol("same file");
    expect(ownsArtifactRename(original, original, 1, 1)).toBe(true);
    expect(ownsArtifactRename(Symbol("same file"), original, 1, 1)).toBe(false);
    expect(ownsArtifactRename(null, original, 1, 1)).toBe(false);
    expect(ownsArtifactRename(original, original, 2, 1)).toBe(false);
  });
  it("classifies by extension, case-insensitively", () => {
    expect(list.map(artType)).toEqual(["slides", "pdf", "md", "code", "image", "other", "doc", "sheet"]);
    expect(extOf("archive.tar.gz")).toBe("gz");
    expect(extOf(".gitignore")).toBe("");
  });
  it("searches name and path", () => {
    expect(searchArtifacts(list, "REPORT").map((x) => x.name)).toEqual(["Report.PDF"]);
    expect(searchArtifacts(list, "out/").length).toBe(list.length);
    expect(searchArtifacts(list, "  ")).toBe(list);
  });
  it("filters by a set of types (empty = all)", () => {
    expect(filterByTypes(list, new Set(["pdf", "doc"])).map((x) => x.name)).toEqual(["Report.PDF", "plan.docx"]);
    expect(filterByTypes(list, new Set())).toBe(list);
  });
  it("sorts newest / name / size", () => {
    expect(sortArtifacts(list, "newest")[0]!.name).toBe("sheet.xlsx");
    expect(sortArtifacts(list, "name").map((x) => x.name).slice(0, 3)).toEqual(["app.ts", "data.bin", "deck.pptx"]);
    expect(sortArtifacts(list, "size")[0]!.name).toBe("pic.PNG");
  });
  it("counts per type", () => {
    expect(typeCounts(list)).toMatchObject({ pdf: 1, image: 1, other: 1 });
  });
  it("optimistic rename keeps the folder and updates the kind", () => {
    expect(renamedPath("out/a.txt", "b.pdf")).toBe("out/b.pdf");
    expect(renamedPath("out\\a.txt", "b.pdf")).toBe("out\\b.pdf");
    expect(renamedPath("a.txt", "b.pdf")).toBe("b.pdf");
    const r = withRenamed(list, "out/deck.pptx", "deck.pdf");
    expect(r.find((x) => x.path === "out/deck.pdf")).toMatchObject({ name: "deck.pdf", kind: "pdf" });
    expect(list.find((x) => x.name === "deck.pptx")).toBeTruthy(); // original untouched: it is the rollback source
  });
  it("optimistic delete", () => {
    expect(withoutPath(list, "out/notes.md")).toHaveLength(list.length - 1);
  });
  it("validates names", () => {
    expect(validateName("a.txt", "")).toMatch(/Enter/);
    expect(validateName("a.txt", "a/b.txt")).toMatch(/slashes/);
    expect(validateName("a.txt", "a:b.txt")).toMatch(/cannot contain/);
    expect(validateName("a.txt", "a.txt ")).toBeNull(); // unchanged after trim: the caller treats it as cancel
    expect(validateName("a.txt", "b.")).toMatch(/end with/);
    expect(validateName("a.txt", "x".repeat(201))).toMatch(/too long/);
    expect(validateName("a.txt", "b.txt")).toBeNull();
  });
});
