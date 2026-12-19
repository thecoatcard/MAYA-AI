import { describe, expect, it } from "vitest";
import { createRpcCore } from "../transport.js";
import { canReindex, watchWorkspaceIndex, type IndexView } from "./useWorkspaceIndex.js";

function setup(cwd = "/alpha") {
  const requests: { id: number; method: string; params: unknown }[] = [];
  const rpc = createRpcCore((line) => requests.push(JSON.parse(line)));
  let view!: IndexView;
  const index = watchWorkspaceIndex(rpc.transport, cwd, (next) => { view = next; });
  const event = (state: string, fields = {}) => rpc.emit("rag.status", { cwd, state, ...fields });
  const result = async (request: number, state: string, fields = {}) => {
    rpc.dispatch(JSON.stringify({ id: requests[request].id, result: { cwd, state, ...fields } }));
    await Promise.resolve();
  };
  const fail = async (request: number, error: string) => {
    rpc.dispatch(JSON.stringify({ id: requests[request].id, error }));
    await Promise.resolve();
  };
  return { rpc, index, requests, event, result, fail, get view() { return view; } };
}

describe("workspace index RPC integration", () => {
  it("keeps the newest event when the initial query completes late and ignores other folders", async () => {
    const s = setup();
    expect(s.requests[0]).toMatchObject({ method: "rag.status", params: {} });
    s.event("idle", { cwd: "/beta", files: 99 });
    expect(s.view.status).toBeUndefined();
    s.event("indexing", { files: 4 });
    await s.result(0, "idle", { files: 1 });
    expect(s.view.status).toMatchObject({ cwd: "/alpha", state: "indexing", files: 4 });
    expect(canReindex(s.view)).toBe(false);
    s.event("idle", { mode: "lexical", message: "Embedder unavailable", files: 8, embedded: 0 });
    expect(s.view.status).toMatchObject({ state: "idle", mode: "lexical", message: "Embedder unavailable", files: 8, embedded: 0 });
    s.index.dispose();
  });

  it("keeps the freshest refresh even without a status event", async () => {
    const s = setup();
    const refresh = s.index.refresh();
    await s.result(1, "idle", { files: 12 });
    await refresh;
    await s.result(0, "idle", { files: 1 });
    expect(s.view.status?.files).toBe(12);
    s.index.dispose();
  });

  it("reindexes explicitly, blocks duplicate requests and keeps completion events ahead of a delayed reply", async () => {
    const s = setup();
    await s.result(0, "error", { message: "Index failed" });
    expect(canReindex(s.view)).toBe(true);
    const pending = s.index.reindex();
    await s.index.reindex();
    expect(s.requests.slice(1)).toEqual([{ id: 2, method: "rag.reindex", params: {} }]);
    expect(s.view.reindexing).toBe(true);
    s.event("idle", { mode: "semantic", embedded: 2 });
    await s.result(1, "indexing");
    await pending;
    expect(s.view.status).toMatchObject({ state: "idle", mode: "semantic", embedded: 2 });
    expect(s.view.reindexing).toBe(false);
    s.index.dispose();
  });

  it("drops pending work when the folder changes and refuses mismatched snapshots", async () => {
    const s = setup();
    await s.result(0, "idle", { cwd: "/beta" });
    expect(s.view.statusError).toMatch(/active folder changed/i);
    expect(canReindex(s.view)).toBe(false);
    void s.index.refresh();
    await s.result(1, "idle");
    const pending = s.index.reindex();
    s.rpc.emit("workspace", { cwd: "/beta" });
    s.event("idle", { files: 20 });
    await s.result(2, "idle", { files: 30 });
    await pending;
    expect(s.view).toEqual({ loading: true });
    await s.index.reindex();
    expect(s.requests).toHaveLength(3);
    s.index.dispose();
  });

  it("shows a request failure and uses the next reindex response when there is no event", async () => {
    const s = setup();
    await s.result(0, "idle");
    const failed = s.index.reindex();
    await s.fail(1, "Workspace is busy");
    await failed;
    expect(s.view.reindexError).toBe("Workspace is busy");
    expect(canReindex(s.view)).toBe(true);

    const retry = s.index.reindex();
    await s.result(2, "indexing", { chunks: 4, embedded: 0 });
    await retry;
    expect(s.view.reindexError).toBeUndefined();
    expect(s.view.status).toMatchObject({ state: "indexing", chunks: 4, embedded: 0 });
    expect(canReindex(s.view)).toBe(false);
    s.index.dispose();
  });

  it("handles disabled indexing and older backends without retrying an unsupported action", async () => {
    const s = setup();
    await s.result(0, "disabled", { message: "Indexing is turned off" });
    await s.index.reindex();
    expect(s.requests).toHaveLength(1);
    s.event("idle");
    const pending = s.index.reindex();
    await s.fail(1, "unknown method: rag.reindex");
    await pending;
    s.event("idle", { files: 2 });
    expect(s.view.reindexUnsupported).toBe(true);
    expect(canReindex(s.view)).toBe(false);
    s.index.dispose();

    const older = setup();
    await older.fail(0, "unknown method: rag.status");
    expect(older.view).toMatchObject({ loading: false, statusUnsupported: true });
    expect(canReindex(older.view)).toBe(false);
    older.index.dispose();
  });
});

it("requests a full rebuild only through the explicit action and surfaces failure", async () => {
  const s = setup();
  const notice = "The existing index is incompatible. Rebuild it to enable semantic search.";
  await s.result(0, "idle", { mode: "lexical", message: notice });
  expect(s.view.status?.message).toBe(notice);
  const pending = s.index.reindex(true);
  expect(s.requests[1]).toMatchObject({ method: "rag.reindex", params: { full: true } });
  s.event("idle", { mode: "lexical", message: "AI Magic Backend is unavailable." });
  await s.result(1, "indexing");
  await pending;
  expect(s.view.status).toMatchObject({ mode: "lexical", message: "AI Magic Backend is unavailable." });
  s.index.dispose();
});
