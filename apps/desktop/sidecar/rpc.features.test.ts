import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Permissions, type Message } from "@coatcard/core";
import { Rpc, type AgentHandlers, type Deps, type TextAgentLike, type VoiceEventsLike } from "./rpc.js";
import { Workspace } from "./workspace.js";
import { diskSessionStore } from "./sessions.js";
import { MEMORY_MAX_BYTES } from "./memory.js";
import { ACTIVITY_CAP, summarizeArgs } from "./activity.js";
import { listArtifacts, recordArtifact } from "./artifacts.js";
import { buildRegistry, trackArtifacts } from "./registry.js";
import { settingsFromEnv, DEFAULT_LIVE_MODELS } from "./env.js";
import { TEST_TIMEOUT_MS } from "./connections.js";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
// 15 s ceiling (returns as soon as the condition holds): autosave goes to the real disk, which is slow when the whole suite runs at once.
async function until(f: () => boolean | Promise<boolean>, ms = 15_000) {
  const t0 = Date.now();
  while (!(await f())) { if (Date.now() - t0 > ms) throw new Error("until timeout"); await tick(5); }
}
const dirs: string[] = [];
const tmp = async (p = "cc-desk-") => { const d = await mkdtemp(join(tmpdir(), p)); dirs.push(d); return d; };
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

interface Opts { env?: NodeJS.ProcessEnv; probes?: Deps["probes"]; composioStatus?: Deps["composioStatus"]; disk?: boolean; stateFile?: boolean; agent?: (h: AgentHandlers, history: Message[]) => TextAgentLike["send"]; taskAgent?: Deps["makeTaskAgent"]; startVoice?: Deps["startVoice"] }
async function setup(o: Opts = {}) {
  const cwd = await tmp();
  const stateDir = await tmp("cc-state-");
  const events: any[] = [];
  const handlers: AgentHandlers[] = [];
  const agents: (TextAgentLike & { abort: ReturnType<typeof vi.fn> })[] = [];
  let voiceEvents: VoiceEventsLike | undefined;
  const workspace = new Workspace({ cwd, file: o.stateFile ? join(stateDir, "workspace.json") : undefined });
  const deps: Deps = {
    workspace,
    sessions: o.disk === false ? undefined : diskSessionStore,
    env: o.env ?? {},
    probes: o.probes,
    composioStatus: o.composioStatus,
    makeAgent: (h) => {
      handlers.push(h);
      const history: Message[] = [];
      const impl = o.agent?.(h, history);
      const a = {
        history, todos: [] as unknown[], abort: vi.fn(),
        send: async (text: string) => {
          history.push({ role: "user", parts: [{ type: "text", text }] });
          const out = impl ? await impl(text) : `echo ${text}`;
          history.push({ role: "model", parts: [{ type: "text", text: out }] });
          return out;
        },
      };
      agents.push(a);
      return a;
    },
    makeTaskAgent: o.taskAgent,
    startVoice: o.startVoice ?? (async ({ events }) => {
      voiceEvents = events;
      return { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() };
    }),
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const call = (method: string, params?: any) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params?: any) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, cwd, stateDir, events, handlers, agents, call, ok, workspace, voiceEvents: () => voiceEvents! };
}
const evs = (s: { events: any[] }, name: string) => s.events.filter((e) => e.event === name).map((e) => e.data);

describe("validation", () => {
  it("rejects bad params for every new method", async () => {
    const { call } = await setup();
    const bad: [string, any][] = [
      ["workspace.set", {}], ["workspace.set", { path: "" }], ["workspace.set", { path: 5 }], ["workspace.set", { path: "x".repeat(5000) }],
      ["sessions.load", {}], ["sessions.load", { id: "../x" }], ["sessions.delete", { id: "a/b" }], ["sessions.rename", { id: "a" }],
      ["sessions.rename", { id: "a", title: "   " }], ["sessions.rename", { id: "a", title: "x".repeat(201) }],
      ["chat.send", { text: "hi", thinking: "yes" }], ["task.run", {}], ["task.run", { text: "" }], ["task.cancel", {}],
      ["memory.set", {}], ["memory.set", { content: 5 }], ["memory.set", { content: "x".repeat(MEMORY_MAX_BYTES + 1) }],
      ["connections.test", { id: "slack" }], ["connections.test", {}],
    ];
    for (const [m, p] of bad) expect((await call(m, p)).error, `${m} ${JSON.stringify(p).slice(0, 40)}`).toMatch(/invalid params/);
  });
});

describe("workspace", () => {
  it("get/set validates, persists a recent list capped at 8, and rebinds agent cwd", async () => {
    const s = await setup({ stateFile: true });
    const first = await s.ok("workspace.get");
    expect(first.cwd).toBe(s.workspace.cwd);
    expect(first.recent).toEqual([]);
    expect((await s.call("workspace.set", { path: "relative/dir" })).error).toMatch(/absolute/);
    expect((await s.call("workspace.set", { path: join(s.cwd, "nope") })).error).toMatch(/does not exist/);
    await writeFile(join(s.cwd, "f.txt"), "x");
    expect((await s.call("workspace.set", { path: join(s.cwd, "f.txt") })).error).toMatch(/Not a directory/);

    await s.ok("chat.send", { text: "hi" });
    await until(() => evs(s, "chat.done").length === 1);
    expect(s.handlers[0].cwd).toBe(s.workspace.cwd);

    const made: string[] = [];
    for (let i = 0; i < 10; i++) { const d = join(s.cwd, `w${i}`); await mkdir(d); made.push(d); await s.ok("workspace.set", { path: d }); }
    const info = await s.ok("workspace.get");
    expect(info.recent.length).toBe(8);
    expect(info.recent[0].name).toBe("w9");
    expect(info.name).toBe("w9");
    // new agent is bound to the new folder, fresh history
    await s.ok("chat.send", { text: "again" });
    await until(() => s.handlers.length === 2);
    expect(s.handlers[1].cwd).toBe(info.cwd);
    // persisted
    const saved = JSON.parse(await readFile(join(s.stateDir, "workspace.json"), "utf8"));
    expect(saved.recent.length).toBe(8);
    const w2 = new Workspace({ cwd: s.cwd, file: join(s.stateDir, "workspace.json") });
    await w2.load();
    expect(w2.info().recent.length).toBe(8);
    expect(evs(s, "workspace").at(-1).name).toBe("w9");
  });

  it("is rejected while a chat is running, and while a task is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({ agent: () => async () => { await gate; return "done"; }, taskAgent: () => ({ send: () => gate.then(() => "x") }) });
    const other = await tmp();
    await s.ok("chat.send", { text: "long" });
    expect((await s.call("workspace.set", { path: other })).error).toMatch(/chat is running/);
    expect((await s.call("sessions.new")).error).toMatch(/chat is running/);
    release();
    await until(async () => !(await s.call("workspace.set", { path: other })).error);

    let rel2!: () => void;
    const gate2 = new Promise<void>((r) => (rel2 = r));
    const s2 = await setup({ taskAgent: () => ({ send: () => gate2.then(() => "x") }) });
    await s2.ok("task.run", { text: "bg" });
    expect((await s2.call("workspace.set", { path: other })).error).toMatch(/task is running/);
    rel2();
    await until(async () => !(await s2.call("workspace.set", { path: other })).error);
  });
});

describe("sessions", () => {
  it("saves a voice-only chat, restores spoken messages and shares history with text turns", async () => {
    const s = await setup();
    await s.ok("voice.start");
    expect(await s.ok("sessions.list")).toEqual([]);
    const voice = s.voiceEvents();
    voice.onText("Find", "user");
    voice.onText(" the entry point.", "user");
    voice.onText("Start in ", "model");
    voice.onText("main.ts.", "model");
    await until(() => evs(s, "session").some((e) => e.title === "Find the entry point."));
    const [item] = await s.ok("sessions.list");
    expect(item).toMatchObject({ title: "Find the entry point.", messageCount: 2 });
    const restored = await s.ok("sessions.load", { id: item.id });
    expect(restored.messages).toMatchObject([
      { role: "user", via: "voice", text: "Find the entry point." },
      { role: "model", via: "voice", text: "Start in main.ts." },
    ]);
    voice.onText("stale data", "model");
    await s.ok("chat.send", { text: "What next?" });
    await until(() => evs(s, "chat.done").length > 0);
    const [after] = await s.ok("sessions.list");
    expect(after).toMatchObject({ id: item.id, messageCount: 4 });
  });

  it("V18/V21 retains only finals as separate persisted utterances at gateway boundaries", async () => {
    const s = await setup();
    await s.ok("voice.start");
    const voice = s.voiceEvents();
    voice.onCaption?.("not final", "user");
    voice.onText("First", "user");
    voice.onText("phrase", "user");
    voice.onTurnComplete?.();
    voice.onText("Second phrase", "user");
    await s.ok("voice.stop");
    expect(evs(s, "voice.caption")).toEqual([{ text: "not final", role: "user" }]);
    voice.onCaption?.("late", "user");
    expect(evs(s, "voice.caption")).toHaveLength(1);
    const [item] = await s.ok("sessions.list");
    expect(item.messageCount).toBe(2);
    const saved = await s.ok("sessions.load", { id: item.id });
    expect(saved.messages).toMatchObject([{ text: "First phrase", via: "voice" }, { text: "Second phrase", via: "voice" }]);
  });

  it("does not save rejected voice text or close on an authorization advisory", async () => {
    let advise: ((info: { expiresAt: string; graceMs: number }) => void) | undefined;
    const s = await setup({ startVoice: async ({ events }) => {
      advise = events.onAuthExpiring;
      return { sendAudio: vi.fn(), sendText: () => ({ ok: false, code: "too_large" }), close: vi.fn() };
    } });
    await s.ok("voice.start");
    const info = { expiresAt: "2026-12-16T14:00:00.000Z", graceMs: 1000 };
    advise?.(info);
    expect(evs(s, "voice.authExpiring")).toEqual([info]);
    expect(evs(s, "voice.closed")).toEqual([]);
    expect(await s.ok("voice.text", { text: "Must not enter history" })).toEqual({ ok: false, code: "too_large" });
    await s.ok("voice.stop");
    expect(await s.ok("sessions.list")).toEqual([]);
    advise?.(info);
    expect(evs(s, "voice.authExpiring")).toEqual([info]);
  });

  it("flushes immediately on voice stop and before starting another session", async () => {
    const s = await setup();
    await s.ok("voice.start");
    s.voiceEvents().onText("Save this before stopping", "user");
    await s.ok("voice.stop");
    expect(await s.ok("sessions.list")).toMatchObject([{ title: "Save this before stopping" }]);
    await s.ok("voice.start");
    s.voiceEvents().onText("End of the reply", "model");
    await s.ok("voice.text", { text: "Typed in voice mode" });
    const { id } = await s.ok("sessions.new");
    const [old] = await s.ok("sessions.list");
    expect(old).toMatchObject({ title: "Save this before stopping", messageCount: 3 });
    expect(old.id).not.toBe(id);
    const restored = await s.ok("sessions.load", { id: old.id });
    expect(restored.messages.at(-1)).toMatchObject({ role: "user", text: "Typed in voice mode" });
  });
  it("lazily creates, autosaves, lists, loads (text only), renames, deletes; emits session events", async () => {
    const s = await setup();
    expect(await s.ok("sessions.list")).toEqual([]);
    await s.ok("chat.send", { text: "  Plan   the launch of project X with a very long title that goes beyond sixty characters easily  " });
    await until(async () => (await s.ok("sessions.list")).length === 1);
    const [item] = await s.ok("sessions.list");
    expect(item.title.length).toBeLessThanOrEqual(60);
    expect(item.title.startsWith("Plan the launch")).toBe(true);
    expect(item.messageCount).toBe(2);
    expect(typeof item.updatedAt).toBe("string");
    const sessionEvents = evs(s, "session");
    expect(sessionEvents[0]).toEqual({ id: item.id, title: "" }); // created lazily on first send
    await until(() => evs(s, "session").some((e) => e.title === item.title));

    // tool-only messages are hidden in the text view
    s.agents[0].history!.push({ role: "model", parts: [{ type: "call", id: "c1", name: "read_file", args: {} }] });
    s.agents[0].history!.push({ role: "user", parts: [{ type: "result", id: "c1", name: "read_file", output: "secret body" }] });
    await s.ok("chat.send", { text: "second" });
    await until(async () => (await s.ok("sessions.list"))[0].messageCount === 6);

    await s.ok("sessions.rename", { id: item.id, title: "My name" });
    await s.ok("chat.send", { text: "third" });
    await until(async () => (await s.ok("sessions.list"))[0].messageCount === 8);
    expect((await s.ok("sessions.list"))[0].title).toBe("My name"); // rename survives autosave

    const { id } = await s.ok("sessions.new");
    expect(s.agents[0].history).toHaveLength(0);
    expect(evs(s, "session").at(-1).id).toBe(id);
    const loaded = await s.ok("sessions.load", { id: item.id });
    expect(loaded.title).toBe("My name");
    expect(loaded.messages.every((m: any) => m.role === "user" || m.role === "model")).toBe(true);
    expect(loaded.messages.map((m: any) => m.text)).toContain("second");
    expect(JSON.stringify(loaded)).not.toContain("secret body");
    expect(s.agents[0].history!.length).toBeGreaterThanOrEqual(8);
    // history is valid for the API: every call is answered
    const h = s.agents[0].history!;
    h.forEach((m, i) => { if (m.parts.some((p) => p.type === "call")) expect(h[i + 1]?.parts.some((p) => p.type === "result")).toBe(true); });

    expect((await s.call("sessions.load", { id: "nonexistent" })).error).toMatch(/No such session/);
    await s.ok("sessions.delete", { id: item.id });
    expect(await s.ok("sessions.list")).toEqual([]);
    expect(evs(s, "session").at(-1)).toEqual({ id: null, title: "" });
    expect((await s.call("sessions.delete", { id: item.id })).error).toMatch(/No such session/);
  });

  it("stores sessions per workspace", async () => {
    const s = await setup();
    await s.ok("chat.send", { text: "in A" });
    await until(async () => (await s.ok("sessions.list")).length === 1);
    const b = await tmp();
    await s.ok("workspace.set", { path: b });
    expect(await s.ok("sessions.list")).toEqual([]);
    expect((await readdir(join(s.cwd, ".coatcard", "sessions"))).length).toBe(1);
  });
});

describe("chat streaming", () => {
  it("streams text.delta, emits one text per reply, text.reset, todos, thinking flag, tool activity", async () => {
    let thinking: boolean[] = [];
    const s = await setup({
      agent: (h) => async () => {
        thinking.push(h.thinking());
        h.onDelta({ type: "text", text: "Hel" });
        h.onDelta({ type: "text", text: "lo" });
        h.onDelta({ type: "reset" });
        h.onDelta({ type: "text", text: "Let me " });
        h.onDelta({ type: "text", text: "check" });
        h.onTool("read_file", { path: "a.txt", content: "FILEBODY".repeat(50) }, "run");
        h.onTodos([{ content: "x", status: "pending" }]);
        h.onDelta({ type: "text", text: "Done." });
        return "Done.";
      },
    });
    await s.ok("chat.send", { text: "go", thinking: true });
    await until(() => evs(s, "chat.done").length === 1);
    expect(s.events.at(-1).event).toBe("chat.done"); // after the final reply and the session save
    expect(s.events.findLastIndex((e) => e.event === "text")).toBeLessThan(s.events.findIndex((e) => e.event === "chat.done"));
    expect(evs(s, "text.delta").map((d) => d.text)).toEqual(["Hel", "lo", "Let me ", "check", "Done."]);
    expect(evs(s, "text.reset")).toHaveLength(1);
    expect(evs(s, "text").map((t: any) => t.text)).toEqual(["Let me check", "Done."]);
    const [{ turnId }] = evs(s, "text.delta");
    expect(turnId).toEqual(expect.any(String));
    expect(evs(s, "todos")).toEqual([{ todos: [{ content: "x", status: "pending" }], turnId }]);
    expect(thinking).toEqual([true]);
    const act = await s.ok("activity.list");
    const t = act.find((a: any) => a.kind === "tool");
    expect(t.title).toContain("read_file");
    expect(t.title).not.toContain("FILEBODY");
    await s.ok("chat.send", { text: "again" });
    await until(() => evs(s, "chat.done").length === 2);
    expect(thinking[1]).toBe(false);
  });

  it("chat.abort aborts the agent and denies pending text permissions", async () => {
    let ask!: AgentHandlers["ask"];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({ agent: (h) => { ask = h.ask; return async () => { await gate; return "x"; }; } });
    await s.ok("chat.send", { text: "go" });
    const p = ask({ name: "bash", risk: "write" }, { command: "ls" });
    await s.ok("chat.abort");
    expect(await p).toBe("deny");
    expect(s.agents[0].abort).toHaveBeenCalled();
    expect(s.events.some((e) => e.event === "permission.cancel")).toBe(true);
    release();
    await until(() => evs(s, "chat.done").length === 1);
    await tick(30);
    expect(evs(s, "chat.done")).toHaveLength(1);
  });

  it("emits redacted error events and records them in activity", async () => {
    const s = await setup({ agent: () => async () => { throw new Error("bad key AIzaSyFAKEFAKEFAKEFAKEFAKEFAKE12345"); } });
    await s.ok("chat.send", { text: "go" });
    await until(() => evs(s, "chat.done").length === 1);
    expect(evs(s, "error")).toHaveLength(1);
    expect(s.events.findIndex((e) => e.event === "error")).toBeLessThan(s.events.findIndex((e) => e.event === "chat.done"));
    expect(JSON.stringify(s.events)).not.toMatch(/AIza/);
    expect((await s.ok("activity.list")).some((a: any) => a.kind === "error")).toBe(true);
  });
});

describe("tasks", () => {
  it("runs with own agent, tags permissions with taskId, enforces 3 concurrent, persists, cancels", async () => {
    const gates: (() => void)[] = [];
    const asks: any[] = [];
    const s = await setup({
      taskAgent: (h) => {
        asks.push(h.ask);
        return {
          abort: () => {},
          send: (t) => new Promise<string>((res, rej) => {
            h.onTodos([{ content: "step", status: "in_progress" }]);
            gates.push(() => {
              if (t === "fail") return rej(new Error("nope sk-abcdefghijklmnopqrstuvwxyz"));
              h.onTodos([{ content: "step", status: "completed" }]);
              res(`result of ${t}`);
            });
          }),
        };
      },
    });
    const a = await s.ok("task.run", { text: "first" });
    const b = await s.ok("task.run", { text: "second" });
    const b2 = await s.ok("task.run", { text: "second-b" });
    expect(a.id).not.toBe(b.id);
    expect(b2.id).not.toBe(b.id);
    expect((await s.call("task.run", { text: "third" })).error).toMatch(/Too many tasks/);
    const upd = evs(s, "task.update");
    expect(upd[0].task).toMatchObject({ id: a.id, status: "running", title: "first" });

    // permission tagged with taskId; cancelling the task denies and cancels the card
    const p = asks[0]({ name: "write_file", risk: "write" }, { path: "x" });
    expect(evs(s, "permission.request")[0].taskId).toBe(a.id);
    await s.ok("task.cancel", { id: a.id });
    expect(await p).toBe("deny");
    expect((await s.call("task.cancel", { id: a.id })).error).toMatch(/not running/);
    expect((await s.call("task.cancel", { id: "zzz" })).error).toMatch(/unknown task/);
    gates[0](); // late completion of the cancelled task must not flip its state
    await tick(20);
    let list = await s.ok("task.list");
    expect(list.find((t: any) => t.id === a.id).status).toBe("cancelled");
    expect(list.find((t: any) => t.id === a.id).finishedAt).toBeTruthy();
    expect(list.find((t: any) => t.id === b.id).todos).toEqual([{ content: "step", status: "in_progress" }]);

    gates[1]();
    await until(async () => (await s.ok("task.list")).find((t: any) => t.id === b.id).status === "done");
    list = await s.ok("task.list");
    expect(list.find((t: any) => t.id === b.id).result).toBe("result of second");

    gates[2](); // second-b
    await until(async () => (await s.ok("task.list")).find((t: any) => t.id === b2.id).status === "done");
    const c = await s.ok("task.run", { text: "fail" });
    gates[3]();
    await until(async () => (await s.ok("task.list")).find((t: any) => t.id === c.id).status === "failed");
    const failed = (await s.ok("task.list")).find((t: any) => t.id === c.id);
    expect(failed.result).not.toMatch(/sk-abc/);

    // persisted, and orphaned 'running' tasks become 'failed' on startup
    await until(async () => { try { return JSON.parse(await readFile(join(s.cwd, ".coatcard", "tasks.json"), "utf8")).tasks.length === 4; } catch { return false; } });
    const file = join(s.cwd, ".coatcard", "tasks.json");
    const j = JSON.parse(await readFile(file, "utf8"));
    j.tasks[0].status = "running"; delete j.tasks[0].finishedAt;
    await writeFile(file, JSON.stringify(j));
    const s2 = await setup();
    await s2.rpc.workspace.set(s.cwd);
    await s2.rpc.tasks.load(s.cwd);
    const l2 = s2.rpc.tasks.list();
    expect(l2.length).toBe(4);
    expect(l2.every((t) => t.status !== "running")).toBe(true);
    expect(l2.find((t) => t.id === j.tasks[0].id)!.status).toBe("failed");
  });

  it("caps stored tasks at 50", async () => {
    const s = await setup({ taskAgent: () => ({ send: async () => "ok" }) });
    for (let i = 0; i < 55; i++) { await s.ok("task.run", { text: `t${i}` }); await until(() => s.rpc.tasks.runningCount() === 0); }
    expect((await s.ok("task.list")).length).toBe(50);
  });

  it("works without makeTaskAgent (falls back to makeAgent) and shutdown cancels running tasks", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({ agent: () => async () => { await gate; return "z"; } });
    await s.ok("task.run", { text: "bg" });
    await until(() => s.agents.length === 1);
    s.rpc.shutdown();
    expect(s.agents[0].abort).toHaveBeenCalled();
    expect((await s.ok("task.list"))[0].status).toBe("cancelled");
    release();
    await tick(80);
  });
});

describe("artifacts", () => {
  it("merges the index with workspace files, newest first, relative paths, no escapes", async () => {
    const s = await setup();
    const out = await tmp("cc-out-");
    await writeFile(join(out, "secret.pdf"), "secret");
    await writeFile(join(s.cwd, "top.docx"), "x");
    await writeFile(join(s.cwd, "ignored.exe"), "x");
    await mkdir(join(s.cwd, "outputs", "a", "b", "c"), { recursive: true });
    await writeFile(join(s.cwd, "outputs", "deck.pptx"), "x");
    await writeFile(join(s.cwd, "outputs", "a", "b", "deep.png"), "x");
    await writeFile(join(s.cwd, "outputs", "a", "b", "c", "toodeep.png"), "x");
    await mkdir(join(s.cwd, "node_modules"), { recursive: true });
    await writeFile(join(s.cwd, "node_modules", "n.pdf"), "x");
    await mkdir(join(s.cwd, "src"), { recursive: true });
    await writeFile(join(s.cwd, "src", "made.ts"), "agent made");
    await writeFile(join(s.cwd, "src", "notindexed.docx"), "x"); // not top-level, not outputs: only found via index
    await utimes(join(s.cwd, "top.docx"), new Date(2020, 1, 1), new Date(2020, 1, 1));

    await recordArtifact(s.cwd, "src/made.ts");
    await recordArtifact(s.cwd, "../escape.txt");
    await recordArtifact(s.cwd, join(out, "secret.pdf")); // absolute outside
    await recordArtifact(s.cwd, "missing.pdf");
    // tampered index pointing outside
    const idxFile = join(s.cwd, ".coatcard", "artifacts.json");
    const idx = JSON.parse(await readFile(idxFile, "utf8"));
    idx.items.push({ path: "../" + out.split(/[\\/]/).pop() + "/secret.pdf", at: "x" }, { path: join(out, "secret.pdf"), at: "x" }, { path: ".coatcard/artifacts.json", at: "x" }, { path: "node_modules/n.pdf", at: "x" });
    await writeFile(idxFile, JSON.stringify(idx));

    // junction/symlink escaping the workspace
    try { await symlink(out, join(s.cwd, "outputs", "link"), "junction"); } catch { /* not permitted: skip */ }

    const list = await s.ok("artifacts.list");
    const paths = list.map((a: any) => a.path);
    expect(paths.sort()).toEqual(["outputs/a/b/deep.png", "outputs/deck.pptx", "src/made.ts", "top.docx"]);
    expect(paths.some((p: string) => p.includes("secret") || p.includes("..") || p.includes("node_modules") || p.includes(".coatcard"))).toBe(false);
    const sorted = await s.ok("artifacts.list");
    expect(sorted.at(-1).path).toBe("top.docx"); // oldest mtime last
    expect(sorted[0]).toMatchObject({ name: expect.any(String), kind: expect.any(String), size: expect.any(Number), modifiedAt: expect.any(String) });
    expect(list.find((a: any) => a.path === "outputs/deck.pptx").kind).toBe("presentation");
    expect(list.find((a: any) => a.path === "outputs/deck.pptx").size).toBe(1);
  });

  it("caps the list at 200", async () => {
    const s = await setup();
    await mkdir(join(s.cwd, "outputs"));
    for (let i = 0; i < 230; i++) await writeFile(join(s.cwd, "outputs", `f${i}.md`), "x");
    expect((await s.ok("artifacts.list")).length).toBe(200);
  });

  it("registry wrapper records only after a successful run", async () => {
    const rec = vi.fn(async () => {});
    const mk = (fail: boolean) => ({ name: "create_pptx", description: "", risk: "write" as const, schema: (await_z()), run: async () => { if (fail) throw new Error("x"); return "ok"; } });
    function await_z() { return { parse: (x: any) => x, safeParse: (x: any) => ({ success: true, data: x }) } as any; }
    const [ok] = trackArtifacts([mk(false)], rec);
    await ok.run({ path: "out/x.pptx" }, { cwd: "/w" });
    expect(rec).toHaveBeenCalledWith("/w", "out/x.pptx");
    const [bad] = trackArtifacts([mk(true)], rec);
    await expect(bad.run({ path: "out/y.pptx" }, { cwd: "/w" })).rejects.toThrow();
    expect(rec).toHaveBeenCalledTimes(1);
    const other = trackArtifacts([{ ...mk(false), name: "read_file" }], rec);
    await other[0].run({ path: "z" }, { cwd: "/w" });
    expect(rec).toHaveBeenCalledTimes(1);
  });
});

it("projects stored text attachments as filenames and keeps only real message timestamps", async () => {
  const stamp = 1780000000000;
  const s = await setup({ agent: (_handlers, history) => async () => {
    history.at(-1)!.createdAt = stamp;
    return "Fixture reply";
  } });
  const text = "Attached file fixture.txt:\n```\nAttachment bytes must stay out of the reopened view\n```\n\nDescribe this";
  await s.ok("chat.send", { text, submissionId: "fixture-echo" });
  await until(() => evs(s, "chat.done").length === 1);
  expect(evs(s, "chat.user")[0]).toMatchObject({ submissionId: "fixture-echo" });
  const sessions = await s.ok("sessions.list");
  const reopened = await s.ok("sessions.load", { id: sessions[0].id });
  expect(reopened.messages[0]).toMatchObject({ role: "user", text: "Describe this", attachmentNames: ["fixture.txt"], createdAt: stamp });
  expect(reopened.messages[1]).toMatchObject({ role: "model", text: "Fixture reply" });
  expect(reopened.messages[1]).not.toHaveProperty("createdAt");
  expect(JSON.stringify(reopened)).not.toContain("Attachment bytes must stay out");
});

describe("memory", () => {
  it("ties project-note saves to the reviewed workspace while retaining legacy requests", async () => {
    const s = await setup();
    const first = await s.ok("memory.get");
    const secondDir = await tmp("cc-notes-second-");
    await s.ok("memory.set", { content: "alpha", expectedPath: first.path });
    await s.ok("workspace.set", { path: secondDir });
    const second = await s.ok("memory.get");
    expect(second.path).not.toBe(first.path);
    expect((await s.call("memory.set", { content: "from first", expectedPath: first.path })).error).toMatch(/working folder changed/);
    expect(await s.ok("memory.get")).toMatchObject({ path: second.path, exists: false });
    await s.ok("memory.set", { content: "beta" });
    expect(await readFile(first.path, "utf8")).toBe("alpha");
    expect(await readFile(second.path, "utf8")).toBe("beta");
  });

  it("get/set COATCARD.md with a 64 KiB cap and atomic write", async () => {
    const s = await setup();
    expect(await s.ok("memory.get")).toEqual({ path: join(s.cwd, "COATCARD.md"), content: "", exists: false });
    const r = await s.ok("memory.set", { content: "# Rules\nbe nice" });
    expect(r).toMatchObject({ exists: true, content: "# Rules\nbe nice" });
    expect(await readFile(join(s.cwd, "COATCARD.md"), "utf8")).toBe("# Rules\nbe nice");
    expect(await s.ok("memory.get")).toMatchObject({ exists: true, content: "# Rules\nbe nice" });
    // exactly at cap ok; multibyte over cap (chars <= 64Ki but bytes > 64Ki) rejected
    await s.ok("memory.set", { content: "a".repeat(MEMORY_MAX_BYTES) });
    expect((await s.call("memory.set", { content: "é".repeat(MEMORY_MAX_BYTES / 2 + 1) })).error).toMatch(/too large/);
    expect((await s.call("memory.set", { content: "a".repeat(MEMORY_MAX_BYTES + 1) })).error).toMatch(/invalid params/);
    expect((await readFile(join(s.cwd, "COATCARD.md"), "utf8")).length).toBe(MEMORY_MAX_BYTES); // failed writes left it intact
    expect((await readdir(s.cwd)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    await writeFile(join(s.cwd, "COATCARD.md"), "z".repeat(MEMORY_MAX_BYTES + 5));
    expect((await s.call("memory.get")).error).toMatch(/larger than/);
  });

  it("refuses a COATCARD.md link that points outside the workspace", async () => {
    const s = await setup();
    const out = await tmp("cc-out-");
    await writeFile(join(out, "victim.md"), "orig");
    try { await symlink(join(out, "victim.md"), join(s.cwd, "COATCARD.md"), "file"); } catch { return; /* symlinks not permitted here */ }
    expect((await s.call("memory.set", { content: "pwn" })).error).toBeTruthy();
    expect(await readFile(join(out, "victim.md"), "utf8")).toBe("orig");
  });
});

describe("connections", () => {
  const env: NodeJS.ProcessEnv = {
    AIMAGIC_TOKEN: "test-aimagic-token-1234567890", AIMAGIC_EMAIL: "me@example.com",
    GITHUB_TOKEN: "fixture retired github", NOTION_TOKEN: "fixture retired notion",
    GMAIL_USER: "retired@example.test", GMAIL_APP_PASSWORD: "fixture retired mail",
  };

  it("reports only AiMagic and never includes inherited retired values", async () => {
    const s = await setup({ env });
    const st = await s.ok("connections.status");
    expect(st).toMatchObject([{ id: "aimagic", configured: true, detail: "Signed in as me@example.com" }]);
    for (const value of Object.values(env)) if (value !== env.AIMAGIC_EMAIL) expect(JSON.stringify(st)).not.toContain(value);
    const none = await setup({ env: { GMAIL_USER: "a@b.c" } });
    expect(await none.ok("connections.status")).toMatchObject([{ id: "aimagic", configured: false }]);
  });

  it("tests AiMagic only and rejects old direct connection test requests", async () => {
    const probes = { aimagic: vi.fn(async () => "AiMagic responded.") };
    const s = await setup({ env, probes });
    expect(await s.ok("connections.test", { id: "aimagic" })).toEqual({ ok: true, message: "AiMagic responded." });
    expect(await s.ok("connections.test", { service: "aimagic" })).toMatchObject({ ok: true, detail: "AiMagic responded." });
    for (const legacy of ["github", "notion", "gmail", "mail"]) {
      expect((await s.call("connections.test", { service: legacy })).error).toMatch(/invalid params/);
      expect((await s.call("connections.test", { id: legacy })).error).toMatch(/invalid params/);
    }
    expect(probes.aimagic).toHaveBeenCalledTimes(2);
    expect(TEST_TIMEOUT_MS).toBe(15_000);
  });
});

describe("verified inline connector assistance", () => {
  const env = () => ({ AIMAGIC_TOKEN: "fixture-token", AIMAGIC_EMAIL: "a@example.test" });

  it("answers progress and a separate account check while the first model is working", async () => {
    let release!: (text: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const status = vi.fn(async (toolkit: string) => toolkit === "gmail" ? "connected" as const : "disconnected" as const);
    const s = await setup({ env: env(), composioStatus: status, agent: h => async () => {
      h.progress?.("executing", "Running an approved action.");
      return pending;
    } });
    await s.ok("chat.send", { text: "Hmm. Can you tell me what all last 10 emails I have received?" });
    await until(() => evs(s, "turn.progress").some(p => p.phase === "executing"));
    const main = evs(s, "turn.start")[0].turnId;
    await s.ok("chat.send", { text: "Any update?" });
    await s.ok("chat.send", { text: "Can you also check if my Notion is connected properly?" });
    await until(() => evs(s, "chat.done").length === 2);
    expect(status.mock.calls.map(c => c[0])).toEqual(["gmail", "notion"]);
    expect(evs(s, "text").map(e => e.text)).toEqual(["Running an approved action.", expect.stringContaining("Notion isn't connected")]);
    expect(evs(s, "text").every(e => e.turnId !== main)).toBe(true);
    release("First result");
    await until(() => evs(s, "chat.done").length === 3 && s.agents[0].history?.length === 4);
    expect(evs(s, "text").at(-1)).toMatchObject({ turnId: main, text: "First result" });
    expect(evs(s, "turn.end").at(-1).timings).toMatchObject({ initializationMs: expect.any(Number), totalMs: expect.any(Number) });
  });

  it("answers the reported spoken Notion and failure follow-up without another model turn", async () => {
    const status = vi.fn(async (toolkit: string) => toolkit === "gmail" ? "connected" as const : "disconnected" as const);
    const generate = vi.fn(async () => { throw new Error("Synthetic connector failure"); });
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("voice.start");
    const voice = s.voiceEvents();
    const ask = (text: string) => {
      voice.onText(text, "user");
      return voice.onChatRequest!("model paraphrase", new AbortController().signal);
    };
    const unread = "I just wanted to know like how many emails are unread in my Gmail.";
    await expect(ask(unread)).rejects.toThrow("Synthetic connector failure");
    await until(() => evs(s, "chat.done").some(e => e.outcome === "failed"));
    expect(generate).toHaveBeenCalledWith(unread);
    voice.onTurnComplete?.();
    await expect(ask("What happen?")).resolves.toContain("previous request failed");
    voice.onTurnComplete?.();
    await expect(ask("Okay. Also, can you just tell me like if I’m connected with my Notion or not?")).resolves.toContain("Notion isn't connected");
    expect(status.mock.calls.map(c => c[0])).toEqual(["gmail", "notion"]);
    expect(generate).toHaveBeenCalledOnce();
    await s.ok("voice.stop");
  });


  it.each([
    ["connected", "Gmail has an active connection", "completed"],
    ["disconnected", "Gmail isn't connected", "completed"],
    ["unknown", "I couldn't verify the Gmail connection", "failed"],
  ] as const)("checks the incident’s spoken Gmail request directly when status is %s", async (state, message, outcome) => {
    const status = vi.fn(async () => state);
    const generate = vi.fn(async () => { throw new Error("A metadata check must not dispatch a model"); });
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("voice.start");
    const voice = s.voiceEvents();
    voice.onText("I just wanted to know like if I'm connected with my Gmail through Compose or not.", "user");
    voice.onText("Can we just check it?", "user");
    const handoff = "Check if Gmail is connected through Composio.";
    await expect(voice.onChatRequest!(handoff, new AbortController().signal)).resolves.toContain(message);
    expect(evs(s, "chat.done")).toHaveLength(1);
    expect(evs(s, "chat.done")[0]).toMatchObject({ outcome });
    expect(status).toHaveBeenCalledExactlyOnceWith("gmail", expect.any(AbortSignal));
    expect(generate).not.toHaveBeenCalled();
    await s.ok("voice.stop");
  });

  it("checks the text equivalent directly rather than discovering or executing an action", async () => {
    const status = vi.fn(async () => "connected" as const);
    const generate = vi.fn(async () => { throw new Error("A metadata check must not dispatch a model"); });
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("chat.send", { text: "Check if Gmail is connected through Composio." });
    await until(() => evs(s, "chat.done").length === 1);
    expect(evs(s, "text").map(e => e.text)).toEqual([expect.stringContaining("Gmail has an active connection")]);
    expect(status).toHaveBeenCalledExactlyOnceWith("gmail", expect.any(AbortSignal));
    expect(generate).not.toHaveBeenCalled();
  });

  it("bounds independent checks and cancels only the selected owner", async () => {
    const s = await setup({ env: env(), composioStatus: async () => new Promise(() => {}) });
    await s.ok("chat.send", { text: "Check my Gmail connection" });
    await s.ok("chat.send", { text: "Is Notion connected?" });
    expect((await s.call("chat.send", { text: "Is GitHub connected?" })).error).toMatch(/already running/);
    const [one, two] = evs(s, "turn.start");
    await s.ok("chat.abort", { turnId: two.turnId });
    await until(() => evs(s, "chat.done").length === 1);
    expect(evs(s, "chat.done")[0]).toMatchObject({ turnId: two.turnId, outcome: "cancelled" });
    await s.ok("chat.abort", { turnId: one.turnId });
    await until(() => evs(s, "chat.done").length === 2);
    expect(evs(s, "text")).toEqual([]);
  });

  it("pauses unmistakable typed intent after one verified status read and does not send the model request", async () => {
    const status = vi.fn(async () => "disconnected" as const);
    const generate = vi.fn(async () => "unexpected model request");
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("chat.send", { text: "Check my Gmail." });
    await until(() => evs(s, "chat.done").length === 1);
    const start = evs(s, "turn.start")[0];
    expect(evs(s, "chat.connection-required")).toEqual([{ sessionId: start.sessionId, turnId: start.turnId, toolkit: "gmail" }]);
    expect(evs(s, "chat.done")[0]).toMatchObject({ outcome: "connection-required", sessionId: start.sessionId });
    expect(status).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
    expect(s.agents[0].history?.[0].parts[0]).toMatchObject({ text: "Check my Gmail." });
  });

  it("CA03: a manual exact status check accepts delayed replies with a bounded budget", async () => {
    const s = await setup({ env: env(), composioStatus: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2_100));
      return "connected";
    } });
    await s.ok("workspace.get"); // settle filesystem startup before installing fake time
    const deadlines: Array<{ ms: number; controller: AbortController }> = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      deadlines.push({ ms, controller });
      return controller.signal;
    });
    vi.useFakeTimers();
    try {
      const delayed = s.ok("composio.toolkit-status", { toolkit: "gmail" });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(await delayed).toEqual({ status: "connected" });
      expect(deadlines.map((x) => x.ms)).toEqual([7_500]);
      const cancelled = s.ok("composio.toolkit-status", { toolkit: "gmail" });
      await vi.advanceTimersByTimeAsync(0);
      deadlines.at(-1)!.controller.abort();
      expect(await cancelled).toEqual({ status: "unknown" });
      await vi.advanceTimersByTimeAsync(2_100);
    } finally { timeout.mockRestore(); vi.useRealTimers(); }
  });

  it("does not infer a connection requirement for unknown status or quoted/ambiguous text", async () => {
    const status = vi.fn(async () => "unknown" as const);
    const generate = vi.fn(async () => "normal response");
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    for (const [i, text] of ['"check my Gmail"', "Check Gmail and Notion", "Open GitHub", "Search Notion", "Check my Gmail"].entries()) {
      await s.ok("chat.send", { text });
      await until(() => evs(s, "chat.done").length === i + 1);
    }
    expect(status).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledTimes(5);
    expect(evs(s, "chat.connection-required")).toEqual([]);
  });

  it("routes spoken user intent through the same pause without saving a duplicate voice transcript", async () => {
    const status = vi.fn(async () => "disconnected" as const);
    const generate = vi.fn(async () => "unexpected model request");
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("voice.start");
    const voice = s.voiceEvents();
    voice.onText("Check my Gmail", "user");
    // Deliberately different model tool argument: only the actual user transcript chooses the card.
    const answer = await voice.onChatRequest!("read my GitHub", new AbortController().signal);
    await until(() => evs(s, "chat.done").length === 1);
    expect(answer).toContain("Connect Gmail");
    expect(evs(s, "chat.connection-required")).toMatchObject([{ toolkit: "gmail", via: "voice" }]);
    expect(evs(s, "session")[0].id).toBe(evs(s, "chat.connection-required")[0].sessionId);
    expect(status).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
    expect(s.agents[0].history?.filter(m => m.role === "user")).toMatchObject([{ via: "voice", parts: [{ text: "Check my Gmail" }] }]);
    await expect(voice.onChatRequest!("check again", new AbortController().signal)).resolves.toContain("already handed off");
    expect(evs(s, "chat.connection-required")).toHaveLength(1);
    expect(status).toHaveBeenCalledOnce();
    await s.ok("voice.stop");
  });

  it("does not dispatch model-generated voice arguments without a matching user transcript", async () => {
    const status = vi.fn(async () => "disconnected" as const);
    const generate = vi.fn(async () => "normal response");
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("voice.start");
    const voice = s.voiceEvents();
    voice.onText("Check my Gmail", "model");
    await expect(voice.onChatRequest!("Check my Gmail", new AbortController().signal)).resolves.toMatch(/repeat/);
    expect(status).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(evs(s, "chat.connection-required")).toEqual([]);
    await s.ok("voice.stop");
  });

  it("bounds a slow connector preflight without treating its timeout as disconnected", async () => {
    const status = vi.fn<NonNullable<Deps["composioStatus"]>>((_toolkit, _signal) => new Promise<"disconnected">(() => {}));
    const generate = vi.fn(async () => "normal response");
    const s = await setup({ env: env(), composioStatus: status, agent: () => generate });
    await s.ok("chat.send", { text: "Check my Gmail" });
    await until(() => evs(s, "chat.done").length === 1, 3_000);
    expect(status).toHaveBeenCalledOnce();
    expect(status.mock.calls[0]?.[1]).toMatchObject({ aborted: true });
    expect(generate).toHaveBeenCalledOnce();
    expect(evs(s, "chat.connection-required")).toEqual([]);
  });

  it("drops an earlier account's status for both typed CTA and watchdog reads", async () => {
    let reply!: (status: "disconnected") => void;
    const lookup = vi.fn(() => new Promise<"disconnected">(resolve => { reply = resolve; }));
    const generate = vi.fn(async () => "unexpected stale generation");
    const s = await setup({ env: env(), composioStatus: lookup, agent: () => generate });
    await s.ok("chat.send", { text: "Check my Gmail" });
    await until(() => lookup.mock.calls.length === 1);
    s.rpc.secrets.apply({ env: { AIMAGIC_TOKEN: "fixture-replacement" } });
    reply("disconnected");
    await until(() => evs(s, "chat.done").length === 1);
    expect(evs(s, "chat.connection-required")).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
    expect(evs(s, "chat.done")[0].outcome).toBe("cancelled");
    const status = s.ok("composio.toolkit-status", { toolkit: "gmail" });
    await until(() => lookup.mock.calls.length === 2);
    s.rpc.secrets.apply({ env: { AIMAGIC_TOKEN: "fixture-replacement-again" } });
    reply("disconnected");
    await expect(status).resolves.toEqual({ status: "unknown" });
  });
});

describe("settings & activity", () => {
  it("settings.get returns models and sign-in state, never the bearer", async () => {
    const s = await setup({ env: { AIMAGIC_TOKEN: "test-aimagic-token-1234567890", AIMAGIC_EMAIL: "me@example.com", COATCARD_MODELS: "m1,m2", COATCARD_LIVE_MODELS: "l1" } });
    const r = await s.ok("settings.get");
    expect(r).toEqual({ models: ["m1", "m2"], liveModels: ["l1"], keyCount: 1, signedIn: true, email: "me@example.com" });
    expect(JSON.stringify(r)).not.toContain("test-aimagic-token");
    expect(settingsFromEnv({}).liveModels).toEqual(DEFAULT_LIVE_MODELS);
    expect(DEFAULT_LIVE_MODELS).toEqual(["gemini-3.8-live", "gemini-3.8-live-extended-thinking"]);
  });

  it("summarizes tool args without bulk content or secrets; ring buffer caps at 200 and emits events", async () => {
    const sum = summarizeArgs({ path: "a.txt", content: "SECRETBODY".repeat(100), token: "ghp_" + "z".repeat(36), n: 3 });
    expect(sum).not.toContain("SECRETBODY");
    expect(sum).not.toContain("ghp_");
    expect(sum).toContain("[1000 chars]");
    expect(sum.length).toBeLessThanOrEqual(100);
    const s = await setup();
    for (let i = 0; i < ACTIVITY_CAP + 20; i++) s.rpc.activity.push("tool", `t${i}`, "run");
    const list = await s.ok("activity.list");
    expect(list.length).toBe(ACTIVITY_CAP);
    expect(list[0].title).toBe("t20");
    expect(list.at(-1)).toMatchObject({ kind: "tool", title: `t${ACTIVITY_CAP + 19}`, status: "run" });
    expect(evs(s, "activity").length).toBe(ACTIVITY_CAP + 20);
    expect(evs(s, "activity")[0].item).toHaveProperty("ts");
  });

  it("voice start/stop land in activity", async () => {
    const s = await setup();
    await s.ok("voice.start");
    await s.ok("voice.stop");
    const titles = (await s.ok("activity.list")).map((a: any) => a.title);
    expect(titles).toEqual(["Voice started", "Voice stopped"]);
  });
});

describe("output redaction env", () => {
  it("keeps the workspace path and gmail address visible but still masks credentials", async () => {
    const { outputRedactionEnv } = await import("./outputRedact.js");
    const { redactSecrets } = await import("@coatcard/tools-fs");
    const env = {
      npm_config_local_prefix: "C:\Users\me\Documents\proj\apps\desktop", GMAIL_USER: "me@example.com",
      GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop", GITHUB_TOKEN: "ghp_" + "q".repeat(36), npm_config__authToken: "npmtoken-123456789",
    } as NodeJS.ProcessEnv;
    const line = JSON.stringify({ cwd: env.npm_config_local_prefix, mail: env.GMAIL_USER, pw: env.GMAIL_APP_PASSWORD, gh: env.GITHUB_TOKEN, npm: env.npm_config__authToken });
    const out = redactSecrets(line, outputRedactionEnv(env));
    expect(out).toContain("proj");
    expect(out).toContain("me@example.com");
    expect(out).not.toContain("abcd efgh");
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("npmtoken");
  });
});

it("registers versioned Office edits from nested folders as desktop artifacts", async () => {
  const cwd = await tmp();
  await mkdir(join(cwd, "revisions"));
  const model = { generate: vi.fn(async (): Promise<Message> => { throw new Error("No provider should be called"); }) };
  const registry = buildRegistry({
    cwd, model, permissions: new Permissions(async () => "deny"), env: { COATCARD_RAG: "off" },
  });
  const call = async (name: string, args: unknown) => {
    const tool = registry.get(name)!;
    expect(tool).toBeDefined();
    return tool.run(tool.schema.parse(args), { cwd });
  };
  await call("create_docx", { path: "revisions/report.docx", blocks: [{ type: "paragraph", text: "Original" }] });
  await call("edit_docx", { path: "revisions/report.docx", out: "revisions/report.v2.docx", operations: [{ op: "append_paragraph", text: "Edited" }] });
  expect(await listArtifacts(cwd)).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "revisions/report.v2.docx", kind: "document" }),
  ]));
  expect(model.generate).not.toHaveBeenCalled();
});

describe("pending voice connection", () => {
  it("does not acknowledge readiness twice and aborts when the user stops before handshake", async () => {
    let signal: AbortSignal | undefined;
    let resolveStart!: (session: { sendAudio: () => void; sendText: () => void; close: () => void }) => void;
    const close = vi.fn();
    const s = await setup({ disk: false, startVoice: (options) => {
      signal = options.signal;
      return new Promise(resolve => { resolveStart = resolve; });
    } });
    const first = s.call("voice.start");
    await until(() => !!signal);
    expect(await s.ok("voice.start")).toEqual({ ok: false, connecting: true });
    expect(await s.ok("voice.audio", { pcmBase64: "AAA=" })).toEqual({ ok: false, code: "unavailable" });
    expect(await s.ok("voice.stop")).toEqual({ ok: true });
    expect(signal?.aborted).toBe(true);
    resolveStart({ sendAudio: vi.fn(), sendText: vi.fn(), close });
    expect((await first).result).toEqual({ ok: false, stopped: true });
    expect(close).toHaveBeenCalledOnce();
  });
});
