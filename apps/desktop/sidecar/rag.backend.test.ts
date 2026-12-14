import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { autoIndex, closeWorkspaces, embedderFromEnv } from "@coatcard/rag";
import { RagManager } from "./rag.js";

const root = realpathSync(tmpdir());
let cwd: string;
afterEach(async () => {
  await closeWorkspaces();
  if (cwd && dirname(realpathSync(cwd)) === root) rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
});
it("publishes lexical mode and a safe diagnostic on Backend failure", async () => {
  cwd = mkdtempSync(join(root, "rag-sidecar-"));
  writeFileSync(join(cwd, "note.ts"), "export const fixtureNote = 1;");
  const fakeFetch = async () => Response.json({ error: "raw provider detail" }, { status: 503 });
  const embedder = embedderFromEnv({ AIMAGIC_TOKEN: "synthetic-token" }, { fetch: fakeFetch });
  let done!: ReturnType<typeof autoIndex>["done"];
  const manager = new RagManager(() => {}, {
    autoIndex(cwd, opts) {
      const h = autoIndex(cwd, { ...opts, embedder });
      done = h.done;
      return h;
    },
    closeWorkspaces,
  }, {});
  manager.open(cwd);
  await done;
  expect(manager.status(cwd)).toMatchObject({ state: "idle", mode: "lexical", files: 1, message: expect.stringContaining("503") });
  expect(manager.status(cwd).message).not.toContain("raw provider detail");
  await manager.close();
});

it("uses the explicit desktop rebuild to replace a stale store after startup preserves it", async () => {
  cwd = mkdtempSync(join(root, "rag-sidecar-"));
  writeFileSync(join(cwd, "note.ts"), "export const fixtureNote = 1;");
  writeFileSync(join(cwd, ".gitignore"), "private.ts\n");
  writeFileSync(join(cwd, "private.ts"), "export const excludedFixture = 2;");
  const legacy = { id: "ollama:legacy", model: "legacy", dim: 2, async embed(texts: string[]) { return texts.map(() => Float32Array.of(1, 0)); } };
  await autoIndex(cwd, { embedder: legacy }).done;
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const { text, model } = JSON.parse(String(init?.body));
    calls.push(...(Array.isArray(text) ? text : [text]));
    return Response.json({ model, ...(Array.isArray(text) ? { embeddings: text.map(() => ({ values: [1, 0] })) } : { embedding: { values: [1, 0] } }) });
  };
  const embedder = embedderFromEnv({ AIMAGIC_TOKEN: "synthetic-token" }, { fetch: fakeFetch });
  let done!: ReturnType<typeof autoIndex>["done"];
  const manager = new RagManager(() => {}, {
    autoIndex(cwd, opts) {
      const h = autoIndex(cwd, { ...opts, embedder });
      done = h.done;
      return h;
    },
    closeWorkspaces,
  }, {});
  manager.open(cwd);
  await done;
  expect(manager.status(cwd)).toMatchObject({ mode: "lexical", message: expect.stringMatching(/Rebuild semantic index/i) });
  expect(calls).toEqual([]);
  manager.reindex(cwd, true);
  await done;
  expect(manager.status(cwd)).toMatchObject({ mode: "semantic", provider: expect.stringContaining("aimagic:backend-v2:") });
  expect(calls.some((text) => text.includes("fixtureNote"))).toBe(true);
  expect(calls.some((text) => text.includes("excludedFixture"))).toBe(false);
  await manager.close();
});
