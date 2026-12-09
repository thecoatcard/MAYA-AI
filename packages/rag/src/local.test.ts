import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { autoEmbedder, closeWorkspaces, embedderFromEnv, getWorkspace, guardWorkspace, hybridSearch, localEmbedder, normalize, ragTools, runIndex, spaceId, type Embedder } from "./index.js";

function vec(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[Math.abs(h) % dim] += 1;
  }
  return v;
}

interface Fake { url: string; server: Server; requests: { model: string; input: string[] }[]; tags: number; close(): Promise<void> }
async function ollama(dim = 32, models = ["nomic-embed-text"]): Promise<Fake> {
  const f: Fake = { url: "", server: undefined as any, requests: [], tags: 0, close: async () => {} };
  f.server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/tags") { f.tags++; res.end(JSON.stringify({ models: [] })); return; }
    if (req.method === "POST" && req.url === "/api/embed") {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const j = JSON.parse(b);
        f.requests.push(j);
        if (!models.includes(j.model)) { res.statusCode = 404; res.end(JSON.stringify({ error: "model not found" })); return; }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ model: j.model, embeddings: j.input.map((t: string) => vec(t, dim)) }));
      });
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(f.server.address() as any).port}`;
  f.close = () => new Promise<void>((r) => { f.server.closeAllConnections?.(); f.server.close(() => r()); });
  return f;
}

let dir: string;
const w = (base: string, rel: string, body: string) => { const p = join(base, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rag-l-")); });
afterEach(async () => { await closeWorkspaces(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe("LocalEmbedder", () => {
  let srv: Fake;
  beforeEach(async () => { srv = await ollama(32); });
  afterEach(() => srv.close());

  it("batches by 16, prefixes nomic documents/queries and discovers the dimension", async () => {
    for (let i = 0; i < 20; i++) w(dir, `f${i}.ts`, `export const value${i} = ${i};\n`);
    const e = localEmbedder({ url: srv.url });
    expect(e.dim).toBe(0);
    const ws = getWorkspace(dir);
    const r = await runIndex(dir, ws.store, e);
    expect(r.embedded).toBe(20);
    expect(e.dim).toBe(32);
    expect(ws.store.stats()).toMatchObject({ dim: 32, model: "local:nomic-embed-text" });
    const docs = srv.requests.filter((q) => q.input[0]!.startsWith("search_document: "));
    expect(docs.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...docs.map((q) => q.input.length))).toBeLessThanOrEqual(16);
    const res = await hybridSearch(ws.store, e, { query: "value7" });
    expect(srv.requests.at(-1)!.input[0]).toBe("search_query: value7");
    expect(res.mode).toBe("hybrid");
    expect(res.hits[0]!.path).toBe("f7.ts");
  });
  it("does not prefix other models", async () => {
    const s2 = await ollama(48, ["mxbai-embed-large"]);
    try {
      const e = localEmbedder({ url: s2.url, model: "mxbai-embed-large" });
      const out = await e.embed(["hello"], "query");
      expect(s2.requests[0]!.input[0]).toBe("hello");
      expect(out[0]!.length).toBe(48);
      expect(e.dim).toBe(48);
    } finally { await s2.close(); }
  });
  it("truncates to COATCARD_EMBED_DIM when smaller than native", async () => {
    const e = localEmbedder({ url: srv.url, dim: 16 });
    const [v] = await e.embed(["x"], "doc");
    expect(v!.length).toBe(16);
  });
  it("gives a docker hint on connection refused and a pull hint for missing models", async () => {
    const dead = await ollama();
    const url = dead.url; await dead.close();
    const err = await localEmbedder({ url }).embed(["x"], "doc").catch((x) => x);
    expect(err.name).toBe("EmbedUnavailableError");
    expect(err.message).toContain("docker compose up -d embeddings");
    const err2 = await localEmbedder({ url: srv.url, model: "nope" }).embed(["x"], "doc").catch((x) => x);
    expect(err2.message).toMatch(/not available.*nope/);
  });
});

describe("provider selection", () => {
  it("env parsing", () => {
    expect(embedderFromEnv({ COATCARD_EMBED_PROVIDER: "none" } as any)).toBeNull();
    expect(embedderFromEnv({ COATCARD_EMBED_PROVIDER: "gemini" } as any)).toBeNull();
    const g = embedderFromEnv({ COATCARD_EMBED_PROVIDER: "aimagic", AIMAGIC_TOKEN: "test-bearer" } as any)!;
    expect(spaceId(g)).toBe("aimagic:gemini-embedding-2-preview");
    const l = embedderFromEnv({ COATCARD_EMBED_PROVIDER: "local", COATCARD_EMBED_MODEL: "bge-m3", COATCARD_EMBED_URL: "http://127.0.0.1:1" } as any)!;
    expect(spaceId(l)).toBe("local:bge-m3");
    const auto = embedderFromEnv({} as any)!;
    expect(auto).toBeTruthy();
  });
  it("auto: local -> gemini -> keyword, with a cached health probe", async () => {
    const mk = (id: string): Embedder => ({ model: id, id, dim: 4, async embed(t) { return t.map(() => normalize([1, 0, 0, 0])); } });
    let t = 0, up = true, probes = 0;
    const a = autoEmbedder({ local: mk("local:m"), gemini: mk("gemini:g"), probe: async () => (probes++, up), now: () => t, probeTtlMs: 60_000 });
    await a.prepare(); expect(a.id).toBe("local:m");
    up = false; t = 30_000; await a.prepare(); expect(a.id).toBe("local:m"); expect(probes).toBe(1); // cached
    t = 61_000; await a.prepare(); expect(a.id).toBe("gemini:g"); expect(probes).toBe(2);
    up = true; t = 130_000; await a.prepare("gemini:g"); expect(a.id).toBe("gemini:g"); // sticky to the index's vector space
    await a.prepare(); expect(a.id).toBe("local:m");
    const none = autoEmbedder({ local: mk("local:m"), gemini: null, probe: async () => false });
    await expect(none.embed(["x"], "doc")).rejects.toThrow(/docker compose up -d embeddings/);
  });
  it("auto with nothing reachable still searches by keyword", async () => {
    w(dir, "a.ts", "export function findMeQuickly() {}\n");
    const none = autoEmbedder({ local: localEmbedder({ url: "http://127.0.0.1:1" }), gemini: null, probe: async () => false });
    const ws = getWorkspace(dir);
    const r = await runIndex(dir, ws.store, none);
    expect(r.embedError).toMatch(/no embedding backend/);
    const res = await hybridSearch(ws.store, none, { query: "findMeQuickly" });
    expect(res.mode).toBe("keyword");
    expect(res.hits[0]!.path).toBe("a.ts");
  });
  it("switching provider/model re-embeds and never mixes dimensions; keyword keeps working meanwhile", async () => {
    w(dir, "a.ts", "export function findMeQuickly() {}\n");
    const mk = (id: string, dim: number, fail = false): Embedder => ({ model: id, id, dim, async embed(t) { if (fail) throw new Error("down"); return t.map((x) => normalize(vec(x, dim))); } });
    const ws = getWorkspace(dir);
    await runIndex(dir, ws.store, mk("local:m1", 8));
    expect(ws.store.stats()).toMatchObject({ embedded: 1, dim: 8, model: "local:m1" });
    const r2 = await runIndex(dir, ws.store, mk("local:m2", 12, true)); // new space, embedding down
    expect(r2.pending).toBe(1);
    expect(ws.store.stats().embedded).toBe(0);
    expect((await hybridSearch(ws.store, mk("local:m2", 12, true), { query: "findMeQuickly" })).hits[0]!.path).toBe("a.ts");
    const r3 = await runIndex(dir, ws.store, mk("local:m2", 12));
    expect(r3.embedded).toBe(1);
    expect(ws.store.stats()).toMatchObject({ embedded: 1, dim: 12, model: "local:m2" });
    // querying with the old space is refused (keyword fallback) instead of comparing mismatched vectors
    const old = await hybridSearch(ws.store, mk("local:m1", 8), { query: "findMeQuickly" });
    expect(old.mode).toBe("keyword");
  });
});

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
