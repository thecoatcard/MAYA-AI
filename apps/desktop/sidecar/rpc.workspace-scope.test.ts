import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatFilePilotRegistry } from "./chat-file-pilot.js";
import type { RagApi } from "./rag.js";
import { Rpc } from "./rpc.js";
import { createVoiceFilePilot } from "./voice-file-pilot.js";
import { Workspace } from "./workspace.js";
import { WorkspaceRunLedger, type WorkspaceRunStatus } from "./workspace-run-ledger.js";

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function setup(rag?: RagApi) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "coatcard-pilot-scope-")));
  const a = join(base, "first");
  const b = join(base, "second");
  clean.push(() => rm(base, { force: true, recursive: true, maxRetries: 3 }));
  await mkdir(a); await mkdir(b);
  const workspace = new Workspace({ cwd: a, explicit: true });
  const events: Array<{ name: string; data: any }> = [];
  const sends: Array<{ cwd: string; text: string }> = [];
  const rpc = new Rpc({
    env: { COATCARD_USER_DATA: join(base, "profile"), COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_FILE_PILOT: "1", COATCARD_DESKTOP_DURABLE_PILOT: "1" },
    workspace, rag,
    makeAgent: ({ cwd }) => ({ send: async (text) => { sends.push({ cwd, text }); return "fixture result"; } }),
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (name, data) => events.push({ name, data }));
  clean.push(() => rpc.shutdown());
  const call = (method: string, params?: Record<string, unknown>) => rpc.handle({ method, params });
  const go = async (path: string) => {
    const r = await call("workspace.set", { path });
    expect(r.error).toBeUndefined();
    expect(r.result).toMatchObject({ cwd: path });
  };
  const of = (name: string) => events.filter((e) => e.name === name).map((e) => e.data);
  await call("workspace.get");
  return { a, b, workspace, rpc, call, go, sends, of };
}

describe("opt-in pilot workspace scope", () => {
  it("reserves Chat's workspace before async preparation and releases the reservation afterward", async () => {
    const s = await setup();
    const entered = deferred<void>();
    const release = deferred<void>();
    const realPrepare = s.rpc.mentions.prepare.bind(s.rpc.mentions);
    vi.spyOn(s.rpc.mentions, "prepare").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return realPrepare(...args);
    });
    const send = s.call("chat.send", { text: "workspace A fixture" });
    try {
      await entered.promise;
      expect((await s.call("workspace.set", { path: s.b })).error).toMatch(/finish preparing/);
      expect(s.sends).toEqual([]);
      expect(s.of("chat.user")).toEqual([]);
      expect(s.workspace.cwd).toBe(s.a);
    } finally { release.resolve(); }
    expect((await send).error).toBeUndefined();
    await vi.waitFor(() => expect(s.of("chat.done")).toHaveLength(1));
    expect(s.sends).toEqual([{ cwd: s.a, text: "workspace A fixture" }]);
    await s.go(s.b);
  });

  it("releases the workspace reservation after preparation fails without delivering content", async () => {
    const s = await setup();
    vi.spyOn(s.rpc.mentions, "prepare").mockRejectedValueOnce(new Error("fixture preparation failed"));
    const failed = await s.call("chat.send", { text: "must not be delivered" });
    expect(failed.error).toBeTruthy();
    expect(s.sends).toEqual([]);
    expect(s.of("chat.user")).toEqual([]);
    await s.go(s.b);
  });

  it("does not publish a prior index completion or start another workspace action during a switch", async () => {
    const handles: Array<{ cwd: string; done: ReturnType<typeof deferred<{}>>; progress: () => void }> = [];
    const rag: RagApi = {
      autoIndex(cwd, options) {
        const done = deferred<{}>();
        handles.push({ cwd, done, progress: () => options?.onProgress?.({ filesDone: 1, filesTotal: 2, chunks: 1, embedded: 0 }) });
        return { status: () => ({ running: true, stats: { files: 1, chunks: 1, embedded: 0, model: null } }), done: done.promise, stop() {} };
      },
      async closeWorkspaces() {},
    };
    const s = await setup(rag);
    const entered = deferred<void>();
    const release = deferred<void>();
    const realSet = s.workspace.set.bind(s.workspace);
    vi.spyOn(s.workspace, "set").mockImplementationOnce(async (p) => {
      entered.resolve();
      await release.promise;
      return realSet(p);
    });
    const moving = s.go(s.b);
    try {
      await entered.promise;
      const count = s.of("rag.status").length;
      handles[0].done.resolve({});
      await Promise.resolve();
      expect(s.of("rag.status")).toHaveLength(count);
      expect((await s.call("chat.send", { text: "must not be delivered" })).error).toMatch(/workspace switch/);
      expect((await s.call("voice.start")).error).toMatch(/workspace switch/);
      expect((await s.call("workspace.set", { path: s.a })).error).toMatch(/workspace switch/);
      expect(s.sends).toEqual([]);
    } finally { release.resolve(); }
    await moving;
    const count = s.of("rag.status").length;
    expect(s.of("rag.status").at(-1)).toMatchObject({ cwd: s.b });
    handles[0].progress();
    expect(s.of("rag.status")).toHaveLength(count);
  });

  it("discards a delayed recovery response even after returning to the same workspace", async () => {
    const s = await setup();
    const started = deferred<void>();
    const stale = deferred<WorkspaceRunStatus>();
    vi.spyOn(WorkspaceRunLedger.prototype, "status").mockImplementationOnce(() => {
      started.resolve();
      return stale.promise;
    });
    const previous = s.call("chat.filePilot.recovery");
    try {
      await started.promise;
      const generation = s.workspace.generation;
      await s.go(s.b);
      await s.go(s.a);
      expect(s.workspace.cwd).toBe(s.a);
      expect(s.workspace.generation).toBe(generation + 2);
    } finally { stale.resolve({ blocked: true, blockedReason: "unknown_outcome", entries: [] }); }
    const dropped = await previous;
    expect(dropped.result).toBeUndefined();
    expect(dropped.error).toMatch(/Workspace changed/);
    expect((await s.call("chat.filePilot.recovery")).result).toMatchObject({ enabled: true, blocked: false, attempts: [] });
    expect(s.of("chat.filePilot.recovery").some((e) => e.blockedReason === "unknown_outcome")).toBe(false);
  });

  it("exposes only guarded file descriptors to Chat and Voice, not connector or admin tools", async () => {
    const chat = buildChatFilePilotRegistry();
    const voice = createVoiceFilePilot({
      root: "/fixture", userData: "/other-profile", current: () => true, canEdit: () => true,
      modeRevision: () => 0, ask: async () => false, receipt: () => {},
    }).tools;
    for (const tools of [chat, voice]) {
      expect(tools.specs().map((t) => t.name).sort()).toEqual(["edit_file", "read_file"]);
      expect(tools.get("composio_execute")).toBeUndefined();
      expect(tools.get("mcp_restart")).toBeUndefined();
    }
  });
});
