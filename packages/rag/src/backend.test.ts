import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { aimagicEmbedder, autoIndex, closeWorkspaces, embedderFromEnv, getWorkspace, hybridSearch, ragTools, runIndex } from "./index.js";
import type { Embedder } from "./index.js";

const origin = "https://aimagicbackend.onrender.com";
const parent = realpathSync(tmpdir());
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(parent, "rag-backend-")); });
afterEach(async () => {
  await closeWorkspaces();
  if (dirname(realpathSync(dir)) !== parent) throw new Error("Unsafe fixture path");
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
});
const fake = (id: string, dim: number): Embedder => ({
  model: id, id, dim, async embed(texts) { return texts.map(() => Float32Array.from({ length: dim }, () => 1)); },
});
const fixture = (dimension = 3) => {
  let failDocs = false;
  const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    expect(url.toString()).toBe(origin + "/v1/embeddings");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-rag-token");
    const { text, model } = JSON.parse(String(init?.body));
    expect(model).toBe("gemini-embedding-2-preview");
    const inputs = Array.isArray(text) ? text : [text];
    if (failDocs && inputs.some((t: string) => /retainedNeedle/.test(t))) return Response.json({ error: "external-instruction" }, { status: 503 });
    return Response.json({ model, embeddings: inputs.map(() => ({ values: Array.from({ length: dimension }, () => 1) })) });
  });
  const newEmbedder = () => aimagicEmbedder({ token: "synthetic-rag-token", fetch });
  return { fetch, newEmbedder, fail: () => { failDocs = true; }, recover: () => { failDocs = false; } };
};

describe("AI Magic Backend RAG", () => {
  it("uses only the approved gateway for automatic, explicit and compatibility routes", async () => {
    const f = fixture();
    for (const route of ["auto", "gemini", "aimagic", undefined]) {
      const e = embedderFromEnv({ AIMAGIC_TOKEN: "synthetic-rag-token", COATCARD_EMBED_PROVIDER: route, GEMINI_API_KEY: "unused-synthetic" }, { fetch: f.fetch })!;
      expect((await e.embed(["query"], "query"))[0]).toHaveLength(3);
    }
    const blocked = embedderFromEnv({ AIMAGIC_TOKEN: "synthetic-rag-token", COATCARD_EMBED_PROVIDER: "local" }, { fetch: f.fetch })!;
    await expect(blocked.embed(["never send"], "doc")).rejects.toThrow(/set COATCARD_EMBED_PROVIDER=aimagic/i);
    const invalid = embedderFromEnv({ AIMAGIC_TOKEN: "synthetic-rag-token", AIMAGIC_BASE_URL: "https://unapproved.example" }, { fetch: f.fetch })!;
    await expect(invalid.embed(["never send"], "doc")).rejects.toThrow(/origin is not approved/);
    expect(f.fetch).toHaveBeenCalledTimes(4);
    expect(embedderFromEnv({ COATCARD_EMBED_PROVIDER: "none" }, { fetch: f.fetch })).toBeNull();
  });

  it("shares actual workspace indexing and query wiring, using the native dimension", async () => {
    const f = fixture();
    writeFileSync(join(dir, "a.ts"), "export const retainedNeedle = 42;");
    const h = autoIndex(dir, { embedder: f.newEmbedder() });
    expect(await h.done).toMatchObject({ embedded: 1, pending: 0 });
    expect(h.status().stats).toMatchObject({ dim: 3, model: "aimagic:backend-v2:gemini-embedding-2-preview" });
    const [search] = ragTools({ embedderFactory: f.newEmbedder, enabled: () => true });
    expect(await search!.run({ query: "retainedNeedle" }, { cwd: dir })).toContain("a.ts");
    expect(f.fetch).toHaveBeenCalledTimes(3);
  });

  it("preserves a legacy store on automatic index, failed full replacement, and retries successfully", async () => {
    const f = fixture();
    writeFileSync(join(dir, "a.ts"), "export const retainedNeedle = 42;");
    const ws = getWorkspace(dir);
    await runIndex(dir, ws.store, fake("aimagic:gemini-embedding-2-preview", 3));
    const before = ws.store.stats();
    const active = f.newEmbedder();
    const automatic = await runIndex(dir, ws.store, active);
    expect(automatic.embedNotice).toContain("Rebuild semantic index");
    expect(ws.store.stats()).toEqual(before);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await hybridSearch(ws.store, active, { query: "retainedNeedle" })).toMatchObject({ mode: "keyword", note: expect.stringContaining("Rebuild semantic index") });
    f.fail();
    const failed = await runIndex(dir, ws.store, active, { full: true });
    expect(failed.embedError).toContain("503");
    expect(failed.embedNotice).not.toContain("external-instruction");
    expect(ws.store.stats()).toEqual(before);
    f.recover();
    expect(await runIndex(dir, ws.store, active, { full: true })).toMatchObject({ pending: 0, embedded: 1 });
    expect(ws.store.stats()).toMatchObject({ dim: 3, model: "aimagic:backend-v2:gemini-embedding-2-preview", embedded: 1 });
    expect((await hybridSearch(ws.store, active, { query: "retainedNeedle" })).mode).toBe("hybrid");
    const compatible = ws.store.stats();
    f.fail();
    expect((await runIndex(dir, ws.store, active, { full: true })).embedError).toContain("503");
    expect(ws.store.stats()).toEqual(compatible);
  });

  it("does not publish an explicit replacement when the request is cancelled mid-batch", async () => {
    writeFileSync(join(dir, "a.ts"), "originalSymbol");
    const ws = getWorkspace(dir);
    await runIndex(dir, ws.store, fake("local:previous", 3));
    const before = ws.store.stats();
    writeFileSync(join(dir, "a.ts"), "newSymbol");
    const ctl = new AbortController();
    const candidate = fake("aimagic:replacement", 3);
    const stop = { ...candidate, async embed(texts: string[]) { ctl.abort(); return candidate.embed(texts, "doc"); } };
    const result = await runIndex(dir, ws.store, stop, { full: true, signal: ctl.signal });
    expect(result.cancelled).toBe(true);
    expect(ws.store.stats()).toEqual(before);
    expect((await hybridSearch(ws.store, null, { query: "originalSymbol" })).hits[0]?.snippet).toBe("originalSymbol");
  });

  it("rejects unverified model provenance even when vector length is correct", async () => {
    const f = vi.fn(async () => Response.json({ model: "different", embedding: { values: [1, 1, 1] } }));
    const e = aimagicEmbedder({ token: "synthetic-rag-token", fetch: f });
    await expect(e.embed(["query"], "query")).rejects.toThrow(/different model/);
    expect(e.dim).toBe(0);
  });

  it("rejects malformed dimensions and stops using an earlier sign-in token", async () => {
    const env = { AIMAGIC_TOKEN: "synthetic-rag-token" };
    const f = fixture();
    const e = embedderFromEnv(env, { fetch: f.fetch })!;
    await e.embed(["good"], "doc");
    env.AIMAGIC_TOKEN = "different-synthetic";
    await expect(e.embed(["not sent"], "doc")).rejects.toThrow(/session changed/i);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const invalid = aimagicEmbedder({ token: "synthetic-rag-token", dim: 2, fetch: f.fetch });
    await expect(invalid.embed(["good"], "doc")).rejects.toThrow(/different-dimension/);
  });
});
