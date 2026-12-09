import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invalidateFileIndex, noteRecentFile, suggestMentions, scorePath } from "./suggest.js";

describe("suggestMentions", () => {
  let root: string;
  const put = (p: string, c = "x") => { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), c); };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "sg-"));
    put(".gitignore", "secret-dir/\n*.log\n");
    put("src/components/Button.tsx"); put("src/components/Card.tsx"); put("src/utils/button-helpers.ts");
    put("src/deep/a/b/c/d/Button.test.ts"); put("README.md"); put("node_modules/x/Button.js"); put("secret-dir/x.ts"); put("app.log");
    put("my docs/notes file.md"); put("dist/out.js");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("basename match outranks deeper path matches", async () => {
    const { items } = await suggestMentions({ cwd: root, query: "button" });
    expect(items[0].label).toBe("src/components/Button.tsx");
    expect(items.map((i) => i.label)).toContain("src/utils/button-helpers.ts");
  });
  it("respects .gitignore and default ignores", async () => {
    const all = (await suggestMentions({ cwd: root, query: "", limit: 100 })).items.map((i) => i.label);
    for (const bad of ["node_modules/x/Button.js", "secret-dir/x.ts", "app.log", "dist/out.js"]) expect(all).not.toContain(bad);
    expect(all.some((l) => l.startsWith("secret-dir"))).toBe(false);
  });
  it("lists directories with a trailing slash", async () => {
    const { items } = await suggestMentions({ cwd: root, query: "components" });
    expect(items[0]).toMatchObject({ kind: "dir", label: "src/components/", insertText: "@src/components/" });
  });
  it("quotes paths with spaces", async () => {
    const { items } = await suggestMentions({ cwd: root, query: "notes" });
    expect(items[0].insertText).toBe('@"my docs/notes file.md"');
  });
  it("fuzzy subsequence matches", async () => {
    const { items } = await suggestMentions({ cwd: root, query: "scbtn" });
    expect(items.map((i) => i.label)).toContain("src/components/Button.tsx");
  });
  it("shallow first for empty query; recents boosted", async () => {
    const empty = (await suggestMentions({ cwd: root, query: "" })).items;
    expect(empty[0].label.split("/").length).toBeLessThanOrEqual(2);
    const before = (await suggestMentions({ cwd: root, query: "", limit: 100 })).items.map((i) => i.label);
    noteRecentFile(root, "src/deep/a/b/c/d/Button.test.ts");
    const after = (await suggestMentions({ cwd: root, query: "", limit: 100 })).items.map((i) => i.label);
    expect(after.indexOf("src/deep/a/b/c/d/Button.test.ts")).toBeLessThan(before.indexOf("src/deep/a/b/c/d/Button.test.ts"));
  });
  it("includes enabled agents as @agent-name", async () => {
    const { items } = await suggestMentions({ cwd: root, query: "rev", agents: [{ name: "reviewer", description: "Reviews code" }] });
    expect(items[0]).toMatchObject({ kind: "agent", insertText: "@agent-reviewer" });
  });
  it("cache invalidation picks up new files", async () => {
    await suggestMentions({ cwd: root, query: "zzz" });
    put("src/zzz-new.ts");
    invalidateFileIndex(root);
    const { items } = await suggestMentions({ cwd: root, query: "zzz" });
    expect(items[0].label).toBe("src/zzz-new.ts");
  });
  it("is fast when warm on 10k files", async () => {
    const big = mkdtempSync(join(tmpdir(), "sgb-"));
    for (let d = 0; d < 100; d++) { mkdirSync(join(big, `d${d}`)); for (let f = 0; f < 100; f++) writeFileSync(join(big, `d${d}`, `file${f}.ts`), ""); }
    await suggestMentions({ cwd: big, query: "x" });
    const t = performance.now();
    const { items } = await suggestMentions({ cwd: big, query: "file42" });
    const ms = performance.now() - t;
    rmSync(big, { recursive: true, force: true });
    expect(items.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(30);
  }, 60_000);
  it("scorePath returns 0 for non-matches", () => {
    expect(scorePath("qqq", { lower: "src/a.ts", base: "a.ts", depth: 1, dir: false })).toBe(0);
  });
});
