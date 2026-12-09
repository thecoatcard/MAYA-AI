import { describe, it, expect, vi } from "vitest";
import { Agent, Permissions, ToolRegistry, type Message, type ModelProvider } from "@coatcard/core";
import { makeAskUserTool } from "@coatcard/tools-agent";
import { Rpc, type Deps } from "./rpc.js";
import type { RagApi, RagHandleLike } from "./rag.js";
import { QuestionBroker } from "./questions.js";
import { dirname } from "node:path";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

const askModel = (args: Record<string, unknown>): ModelProvider => {
  let n = 0;
  return {
    generate: async (req) => {
      if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "q1", name: "ask_user", args }] } as Message;
      const res = req.messages.flatMap((m) => m.parts).filter((p) => p.type === "result").map((p: any) => p.output);
      return { role: "model", parts: [{ type: "text", text: `got: ${res.join("|")}` }] } as Message;
    },
  };
};

function setup(o: { args?: Record<string, unknown>; rag?: RagApi; env?: NodeJS.ProcessEnv } = {}) {
  const events: any[] = [];
  const args = o.args ?? { question: "Which?", header: "Pick", options: [{ label: "A (Recommended)", value: "a" }, { label: "B" }] };
  let voiceH: any;
  const deps: Deps = {
    rag: o.rag,
    env: o.env,
    makeAgent: (h) => new Agent({
      model: askModel(args), tools: new ToolRegistry([makeAskUserTool()]), permissions: new Permissions(h.ask as any), system: "", compaction: false,
      ctx: { cwd: ".", ask: h.askUser }, onText: h.onText, onTool: h.onTool, onToolStart: h.onToolStart, onToolEnd: h.onToolEnd,
    }),
    makeTaskAgent: (h) => new Agent({
      model: askModel(args), tools: new ToolRegistry([makeAskUserTool()]), permissions: new Permissions(h.ask as any), system: "", compaction: false, ctx: { cwd: ".", ask: h.askUser },
    }),
    startVoice: async (h) => { voiceH = h; return { sendAudio() {}, sendText() {}, close: vi.fn() }; },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const req = () => events.filter((e) => e.event === "question.request").map((e) => e.data);
  return { rpc, events, req, voice: () => voiceH };
}

describe("question flow (chat)", () => {
  it("emits question.request with a step running while waiting, answer resolves the agent, steps/activity recorded", async () => {
    const s = setup();
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.req().length === 1);
    const q = s.req()[0];
    expect(q).toMatchObject({ id: expect.any(String), turnId: expect.any(String), header: "Pick", question: "Which?", allowFreeText: false, options: [{ label: "A (Recommended)", value: "a" }, { label: "B" }] });
    const step = s.events.filter((e) => e.event === "step").map((e) => e.data).find((x) => x.tool === "ask_user");
    expect(step).toMatchObject({ status: "running", turnId: q.turnId });
    await new Promise((r) => setTimeout(r, 20));
    expect((await s.rpc.handle({ id: 1, method: "question.reply", params: { id: q.id, answer: { selected: ["a"] } } })).result).toEqual({ ok: true });
    await until(() => s.events.some((e) => e.event === "chat.done"));
    expect(s.events.find((e) => e.event === "text").data.text).toBe("got: User selected: A (Recommended)");
    const last = s.events.filter((e) => e.event === "step").map((e) => e.data).filter((x) => x.tool === "ask_user").at(-1);
    expect(last.status).toBe("done");
    expect(last.endedAt - last.startedAt).toBeGreaterThanOrEqual(15); // waiting counts
    expect(s.rpc.activity.list().some((a) => a.title.startsWith("ask_user: Which?") && a.status === "waiting")).toBe(true);
    expect(s.rpc.activity.list().some((a) => a.title.startsWith("ask_user: Which?") && a.status === "answered")).toBe(true);
  });

  it("unknown and duplicate ids error cleanly; invalid answers leave the question pending", async () => {
    const s = setup();
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.req().length === 1);
    const id = s.req()[0].id;
    expect((await s.rpc.handle({ id: 1, method: "question.reply", params: { id: "nope", answer: { cancelled: true } } })).error).toMatch(/unknown question/);
    expect((await s.rpc.handle({ id: 2, method: "question.reply", params: { id, answer: { selected: ["zzz"] } } })).error).toMatch(/not offered/);
    expect((await s.rpc.handle({ id: 3, method: "question.reply", params: { id, answer: { text: "hi" } } })).error).toMatch(/free text/);
    expect((await s.rpc.handle({ id: 4, method: "question.reply", params: { id, answer: {} } })).error).toMatch(/empty/);
    expect((await s.rpc.handle({ id: 5, method: "question.reply", params: { id, answer: { selected: ["a", "B"] } } })).error).toMatch(/only one/);
    expect((await s.rpc.handle({ id: 6, method: "question.reply", params: { id, answer: { selected: ["x".repeat(300)] } } })).error).toMatch(/invalid params/);
    expect(s.rpc.questions.size).toBe(1);
    expect((await s.rpc.handle({ id: 7, method: "question.reply", params: { id, answer: { selected: ["B"] } } })).result).toEqual({ ok: true });
    expect((await s.rpc.handle({ id: 8, method: "question.reply", params: { id, answer: { selected: ["B"] } } })).error).toMatch(/unknown question/); // duplicate
    await until(() => s.events.some((e) => e.event === "chat.done"));
    expect(s.events.find((e) => e.event === "text").data.text).toBe("got: User selected: B");
  });

  it("free text questions accept text; cancelled reply skips", async () => {
    const s = setup({ args: { question: "Topic?" } });
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.req().length === 1);
    expect(s.req()[0]).toMatchObject({ allowFreeText: true });
    expect(s.req()[0].options).toBeUndefined();
    await s.rpc.handle({ method: "question.reply", params: { id: s.req()[0].id, answer: { cancelled: true } } });
    await until(() => s.events.some((e) => e.event === "chat.done"));
    expect(s.events.find((e) => e.event === "text").data.text).toMatch(/skipped/);
    expect(s.events.some((e) => e.event === "question.cancel")).toBe(false); // the UI itself skipped
  });

  it("chat.abort cancels the pending question (question.cancel) and the turn ends", async () => {
    const s = setup();
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.req().length === 1);
    const id = s.req()[0].id;
    await s.rpc.handle({ method: "chat.abort" });
    await until(() => s.events.some((e) => e.event === "chat.done"));
    expect(s.events).toContainEqual({ event: "question.cancel", data: { id } });
    expect(s.rpc.questions.size).toBe(0);
    expect((await s.rpc.handle({ id: 1, method: "question.reply", params: { id, answer: { cancelled: true } } })).error).toMatch(/unknown question/);
  });

  it("client.gone and shutdown cancel pending questions", async () => {
    const s = setup();
    await s.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s.req().length === 1);
    await s.rpc.handle({ method: "client.gone" });
    await until(() => s.events.some((e) => e.event === "chat.done"));
    expect(s.events.filter((e) => e.event === "question.cancel")).toHaveLength(1);
    const s2 = setup();
    await s2.rpc.handle({ method: "chat.send", params: { text: "go" } });
    await until(() => s2.req().length === 1);
    s2.rpc.shutdown();
    await until(() => s2.events.some((e) => e.event === "chat.done"));
    expect(s2.events.some((e) => e.event === "question.cancel")).toBe(true);
  });
});

describe("question flow (tasks, voice)", () => {
  it("task: tagged with taskId, status waiting-input (waitingForUser) while pending, cleared on reply", async () => {
    const s = setup();
    const { result } = (await s.rpc.handle({ method: "task.run", params: { text: "do it" } })) as any;
    await until(() => s.req().length === 1);
    const q = s.req()[0];
    expect(q.taskId).toBe(result.id);
    expect(s.rpc.tasks.list()[0]).toMatchObject({ status: "waiting-input", waitingForUser: true });
    expect(s.events.filter((e) => e.event === "task.update").at(-1).data.task).toMatchObject({ status: "waiting-input", waitingForUser: true });
    await s.rpc.handle({ method: "question.reply", params: { id: q.id, answer: { selected: ["B"] } } });
    await until(() => s.rpc.tasks.list()[0].status === "done");
    expect(s.rpc.tasks.list()[0].waitingForUser).toBeUndefined();
    expect(s.rpc.tasks.list()[0].result).toBe("got: User selected: B");
  });

  it("task.cancel cancels its pending question", async () => {
    const s = setup();
    const { result } = (await s.rpc.handle({ method: "task.run", params: { text: "do it" } })) as any;
    await until(() => s.req().length === 1);
    const id = s.req()[0].id;
    await s.rpc.handle({ method: "task.cancel", params: { id: result.id } });
    expect(s.events).toContainEqual({ event: "question.cancel", data: { id } });
    expect(s.rpc.questions.size).toBe(0);
    expect(s.rpc.tasks.list()[0]).toMatchObject({ status: "cancelled" });
    expect(s.rpc.tasks.list()[0].waitingForUser).toBeUndefined();
  });

  it("voice: askUser is routed to the UI; voice.stop and workspace change cancel it", async () => {
    const s = setup();
    await s.rpc.handle({ method: "voice.start" });
    const p = s.voice().askUser({ question: "Voice?", options: [{ label: "Yes" }] });
    await until(() => s.req().length === 1);
    expect(s.req()[0]).toMatchObject({ turnId: "voice", question: "Voice?" });
    await s.rpc.handle({ method: "voice.stop" });
    expect(await p).toEqual({ cancelled: true });
    expect(s.events.some((e) => e.event === "question.cancel")).toBe(true);
    await s.rpc.handle({ method: "voice.start" });
    const p2 = s.voice().askUser({ question: "again", options: [{ label: "Yes" }] });
    await until(() => s.req().length === 2);
    s.voice().events.onClose("gone");
    expect(await p2).toEqual({ cancelled: true });
  });
});

describe("QuestionBroker", () => {
  it("caps pending questions (extra ones resolve cancelled immediately) and enforces a hard timeout", async () => {
    vi.useFakeTimers();
    try {
      const events: any[] = [];
      const b = new QuestionBroker((e, d) => events.push({ e, d }), { maxPending: 2, maxWaitMs: 1000 });
      const ask = b.asker("text");
      const a1 = ask({ question: "1" }), a2 = ask({ question: "2" });
      expect(await ask({ question: "3" })).toEqual({ cancelled: true });
      expect(events.filter((x) => x.e === "question.request")).toHaveLength(2);
      vi.advanceTimersByTime(1001);
      expect(await a1).toEqual({ cancelled: true });
      expect(await a2).toEqual({ cancelled: true });
      expect(events.filter((x) => x.e === "question.cancel")).toHaveLength(2);
      expect(b.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("selected values are validated against offered values or labels; free text lets custom values through", async () => {
    const b = new QuestionBroker(() => {});
    const p = b.asker("text")({ question: "q", options: [{ label: "One", value: "1" }], allowFreeText: true });
    const id = [...(b as any).pending.keys()][0];
    b.reply({ id, answer: { selected: ["custom"], text: " free " } });
    expect(await p).toEqual({ selected: ["custom"], text: "free" });
  });
});

describe("rag wiring", () => {
  const fakeApi = () => {
    const handles: Array<RagHandleLike & { cwd: string; stop: ReturnType<typeof vi.fn>; finish(cancelled?: boolean): void; progress?: (p: any) => void; running: boolean }> = [];
    const api: RagApi = {
      autoIndex: vi.fn((cwd: string, o?: any) => {
        let finish!: (cancelled?: boolean) => void;
        const done = new Promise<{ cancelled?: boolean }>((r) => { finish = (cancelled) => { h.running = false; r({ cancelled }); }; });
        const h: any = {
          cwd, running: true, progress: o?.onProgress, finish, done, stop: vi.fn(),
          status: () => ({ running: h.running, progress: h.running ? { filesDone: 1, filesTotal: 4, chunks: 5, embedded: 2 } : undefined, stats: { files: 4, chunks: h.running ? 5 : 12, embedded: h.running ? 2 : 12, model: "nomic-embed-text" } }),
        };
        handles.push(h);
        return h;
      }),
      closeWorkspaces: vi.fn(async () => {}),
    };
    return { api, handles };
  };

  it("indexes on first request, again on workspace.set with the previous handle stopped; rag.status events and method", async () => {
    const { api, handles } = fakeApi();
    const s = setup({ rag: api });
    const first = (await s.rpc.handle({ id: 1, method: "workspace.get" })).result as any;
    expect(api.autoIndex).toHaveBeenCalledTimes(1);
    expect((api.autoIndex as any).mock.calls[0][0]).toBe(first.cwd);
    expect(s.events.find((e) => e.event === "rag.status").data).toMatchObject({ cwd: first.cwd, state: "indexing", chunks: 5 });
    expect((await s.rpc.handle({ id: 2, method: "rag.status" })).result).toMatchObject({ cwd: first.cwd, state: "indexing", embedded: 2 });
    handles[0].finish();
    await until(() => s.events.some((e) => e.event === "rag.status" && e.data.state === "idle"));
    expect(s.events.filter((e) => e.event === "rag.status").at(-1).data).toMatchObject({ state: "idle", files: 4, chunks: 12, embedded: 12, provider: "nomic-embed-text" });

    const dir = process.cwd().includes("apps") ? process.cwd() : `${process.cwd()}/apps`;
    const set = await s.rpc.handle({ id: 3, method: "workspace.set", params: { path: dir } });
    expect(set.error).toBeUndefined();
    expect(api.autoIndex).toHaveBeenCalledTimes(2);
    expect((api.autoIndex as any).mock.calls[1][0]).toBe((set.result as any).cwd);
    expect(handles[0].stop).not.toHaveBeenCalled(); // already finished: nothing to stop
    // switching while the second one still runs stops it
    const dir2 = dirname(dir);
    await s.rpc.handle({ id: 4, method: "workspace.set", params: { path: dir2 } });
    expect(handles[1].stop).toHaveBeenCalled();
    expect(api.autoIndex).toHaveBeenCalledTimes(3);
    handles[1].finish(); // a superseded run must not publish a stale status
    await new Promise((r) => setTimeout(r, 10));
    expect(s.events.filter((e) => e.event === "rag.status").at(-1).data.cwd).toBe((await s.rpc.handle({ method: "workspace.get" }) as any).result.cwd);
  });

  it("shutdown stops indexing and closes workspaces", async () => {
    const { api, handles } = fakeApi();
    const s = setup({ rag: api });
    await s.rpc.handle({ method: "workspace.get" });
    s.rpc.shutdown();
    expect(handles[0].stop).toHaveBeenCalled();
    await until(() => (api.closeWorkspaces as any).mock.calls.length === 1);
  });

  it("reindex joins the running pass and restarts after completion", async () => {
    const { api, handles } = fakeApi();
    const s = setup({ rag: api });
    expect((await s.rpc.handle({ method: "rag.reindex" })).result).toMatchObject({ state: "indexing" });
    expect(api.autoIndex).toHaveBeenCalledTimes(1);
    handles[0].finish();
    await until(() => s.events.some((e) => e.event === "rag.status" && e.data.mode === "semantic"));
    expect((await s.rpc.handle({ method: "rag.reindex" })).result).toMatchObject({ state: "indexing" });
    expect(api.autoIndex).toHaveBeenCalledTimes(2);
  });

  it("retries once when opening a workspace joins a cancelled index pass", async () => {
    const { api, handles } = fakeApi();
    const s = setup({ rag: api });
    await s.rpc.handle({ method: "rag.status" });
    handles[0].finish(true);
    await until(() => handles.length === 2);
    handles[1].finish(true);
    await until(() => s.events.filter((e) => e.event === "rag.status").at(-1)?.data.state === "idle");
    expect(handles).toHaveLength(2);
  });

  it("COATCARD_RAG=off: no indexing, state disabled", async () => {
    const { api } = fakeApi();
    const s = setup({ rag: api, env: { COATCARD_RAG: "off" } });
    await s.rpc.handle({ method: "workspace.get" });
    expect(api.autoIndex).not.toHaveBeenCalled();
    expect((await s.rpc.handle({ id: 1, method: "rag.status" })).result).toMatchObject({ state: "disabled" });
    expect(s.events.find((e) => e.event === "rag.status").data).toMatchObject({ state: "disabled", message: expect.stringContaining("COATCARD_RAG") });
  });

  it("refused workspace (guard) surfaces as rag.status refused without an error event", async () => {
    const refusing: RagApi = {
      autoIndex: () => ({
        status: () => ({ running: false, stats: { files: 0, chunks: 0, embedded: 0, model: null }, last: { refused: "refusing to index a home directory" }, error: "refusing to index a home directory" }),
        done: Promise.resolve({ refused: "refusing to index a home directory" }), stop() {},
      }),
      closeWorkspaces: async () => {},
    };
    const s = setup({ rag: refusing });
    await s.rpc.handle({ method: "workspace.get" });
    expect(s.events.find((e) => e.event === "rag.status").data).toMatchObject({ state: "refused", message: "refusing to index a home directory" });
    expect(s.events.some((e) => e.event === "error")).toBe(false);
  });

  it("without a rag api rag.status is disabled; autoIndex throwing is reported as an indexing error", async () => {
    const s = setup();
    expect((await s.rpc.handle({ id: 1, method: "rag.status" })).result).toMatchObject({ state: "disabled" });
    const s2 = setup({ rag: { autoIndex: () => { throw new Error("boom"); }, closeWorkspaces: async () => {} } });
    expect((await s2.rpc.handle({ id: 1, method: "workspace.get" })).error).toBeUndefined();
    expect(s2.events.find((e) => e.event === "rag.status").data).toMatchObject({ state: "error", message: "boom" });
  });
});
