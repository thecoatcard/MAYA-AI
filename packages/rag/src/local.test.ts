import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { closeWorkspaces, getWorkspace, guardWorkspace, normalize, ragTools, runIndex, type Embedder } from "./index.js";

function vec(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[Math.abs(h) % dim] += 1;
  }
  return v;
}

let dir: string;
const w = (base: string, rel: string, body: string) => { const p = join(base, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rag-l-")); });
afterEach(async () => { await closeWorkspaces(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe("scoping", () => {
  const fakeEmb = (): Embedder => ({ model: "f", dim: 16, async embed(t) { return t.map((x) => normalize(vec(x, 16))); } });
  it("one ragTools instance serves two workspaces without leaking chunks", async () => {
    const other = mkdtempSync(join(tmpdir(), "rag-l2-"));
    try {
      w(dir, "a.ts", "export function onlyInAlpha() {}\n");
      w(other, "b.ts", "export function onlyInBeta() {}\n");
      const s = ragTools({ embedderFactory: fakeEmb })[0]!;
      const a1 = await s.run({ query: "onlyInAlpha" }, { cwd: dir });
      expect(a1).toContain("a.ts");
      const b1 = await s.run({ query: "onlyInAlpha" }, { cwd: other });
      expect(b1).not.toContain("a.ts");
      expect(await s.run({ query: "onlyInBeta" }, { cwd: other })).toContain("b.ts");
      expect(await s.run({ query: "onlyInBeta" }, { cwd: dir })).not.toContain("b.ts");
      expect(existsSync(join(dir, ".coatcard", "rag", "index.sqlite"))).toBe(true);
      expect(existsSync(join(other, ".coatcard", "rag", "index.sqlite"))).toBe(true);
      expect(getWorkspace(dir)).not.toBe(getWorkspace(other));
      expect(getWorkspace(dir)).toBe(getWorkspace(dir + "/."));
    } finally { await closeWorkspaces(other); rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  it("tracks session state, flags already-seen results, supports on/off and prunes old sessions", async () => {
    w(dir, "a.ts", "export function sharedThing() {}\n");
    const tools = ragTools({ embedderFactory: fakeEmb, scope: "sess-1", maxSessions: 2 });
    const [search, status, , scope] = [tools[0]!, tools[1]!, tools[2]!, tools[3]!];
    expect(await search.run({ query: "sharedThing" }, { cwd: dir })).not.toContain("already seen");
    expect(await search.run({ query: "sharedThing" }, { cwd: dir })).toContain("already seen this session");
    expect(existsSync(join(dir, ".coatcard", "rag", "sessions", "sess-1.json"))).toBe(true);
    const st = await status.run({}, { cwd: dir });
    expect(st).toContain("workspace: ");
    expect(st).toMatch(/files: 1, chunks: 1/);
    expect(st).toContain("session scope: sess-1");
    expect(await scope.run({ enabled: false }, { cwd: dir })).toContain("search off");
    expect(await search.run({ query: "sharedThing" }, { cwd: dir })).toMatch(/switched off for this session/);
    await scope.run({ enabled: true, forget: true }, { cwd: dir });
    expect(await search.run({ query: "sharedThing" }, { cwd: dir })).not.toContain("already seen");
    // a different session (ctx.sessionId wins) has its own state; old ones are pruned
    for (const id of ["s2", "s3", "s4", "s5"]) await search.run({ query: "sharedThing" }, { cwd: dir, sessionId: id } as any);
    expect(readdirSync(join(dir, ".coatcard", "rag", "sessions")).filter((n) => n.endsWith(".json")).length).toBeLessThanOrEqual(3);
    // no scope: stateless
    const bare = ragTools({ embedderFactory: fakeEmb })[0]!;
    expect(await bare.run({ query: "sharedThing" }, { cwd: dir })).not.toContain("already seen");
  });
  it("COATCARD_RAG off switch", async () => {
    const s = ragTools({ embedderFactory: () => null, enabled: () => false })[0]!;
    expect(await s.run({ query: "x" }, { cwd: dir })).toMatch(/turned off/);
    expect(existsSync(join(dir, ".coatcard"))).toBe(false);
  });
});

describe("guards", () => {
  it("refuses roots and home-level directories without touching them", async () => {
    for (const d of [homedir(), join(homedir(), "Documents"), join(homedir(), "Desktop"), process.platform === "win32" ? "C:\\" : "/"]) expect(guardWorkspace(d)).toMatch(/refusing to index/);
    expect(guardWorkspace(dir)).toBeUndefined();
    const t = ragTools({ embedderFactory: () => null });
    expect(await t[0]!.run({ query: "x" }, { cwd: homedir() })).toMatch(/refusing to index/);
    expect(await t[1]!.run({}, { cwd: homedir() })).toMatch(/refusing to index/);
    expect(() => getWorkspace(homedir())).toThrow(/refusing/);
  });
  it("refuses very large workspaces unless forced", async () => {
    for (let i = 0; i < 6; i++) w(dir, `f${i}.ts`, `export const v${i} = 1;\n`);
    const ws = getWorkspace(dir);
    const r = await runIndex(dir, ws.store, null, { maxFiles: 5 });
    expect(r.refused).toMatch(/more than 5 indexable files/);
    expect(ws.store.stats().files).toBe(0);
    const ok = await runIndex(dir, ws.store, null, { maxFiles: 5, allowLarge: true });
    expect(ok.refused).toBeUndefined();
    expect(ok.filesTotal).toBe(6);
  });
});
