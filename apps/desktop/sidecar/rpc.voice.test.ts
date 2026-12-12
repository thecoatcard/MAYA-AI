import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModeController, type Message } from "@coatcard/core";
import { makeExitPlanModeTool, PLAN_APPROVED_TEXT } from "@coatcard/tools-agent";
import { Rpc, type Deps } from "./rpc.js";
import { makeVoiceTools, VOICE_HINT } from "./server.js";
import { memorySessionStore } from "./sessions.js";
import { Workspace } from "./workspace.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-voice-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may still hold a handle */ } });

const until = async (f: () => boolean) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > 3000) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
};

type StartVoiceHandlers = Parameters<Deps["startVoice"]>[0];

function setup() {
  const cwd = tmp();
  const events: Array<{ event: string; data: any }> = [];
  const modes = new ModeController("manual");
  const sessions = memorySessionStore();
  const history: Message[] = [];
  let vh: StartVoiceHandlers | undefined;
  const voice = { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() };
  const deps: Deps = {
    modes,
    sessions,
    workspace: new Workspace({ cwd, explicit: true }),
    makeAgent: () => ({ history, send: async () => "" }),
    startVoice: async (h) => { vh = h; return voice; },
    env: { COATCARD_RAG: "off" },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const call = (method: string, params: any = {}) => rpc.handle({ id: 1, method, params });
  return {
    rpc,
    call,
    cwd,
    modes,
    sessions,
    history,
    events,
    voice,
    vh: () => vh!,
    of: (event: string) => events.filter((e) => e.event === event).map((e) => e.data),
  };
}

describe("voice sidecar wiring", () => {
  it("voice.start wires reviewPlan, onNote, onTodos, and voice.stop/onClose cancel pending voice plans", async () => {
    const s = setup();
    expect((await s.call("voice.start")).result).toEqual({ ok: true });
    const h = s.vh();
    expect(typeof h.reviewPlan).toBe("function");
    expect(typeof h.onNote).toBe("function");
    expect(typeof h.onTodos).toBe("function");

    const todos = [{ content: "Explain Java", status: "in_progress" as const }];
    h.onTodos!(todos);
    expect(s.of("todos")).toContainEqual({ todos });

    const p1 = h.reviewPlan("# Plan 1");
    await until(() => s.of("plan.request").length === 1);
    const req1 = s.of("plan.request")[0];
    expect(req1).toMatchObject({ turnId: "voice", plan: "# Plan 1" });

    expect((await s.call("voice.stop")).result).toEqual({ ok: true });
    expect(s.voice.close).toHaveBeenCalledOnce();
    expect(await p1).toEqual({ decision: "reject", feedback: "Plan review was cancelled." });
    expect(s.of("plan.cancel")).toContainEqual({ id: req1.id });
    expect((await s.call("plan.reply", { id: req1.id, decision: "approve-manual" })).error).toMatch(/unknown plan id/);

    // Stale callbacks from the stopped session do not emit events.
    const countBefore = s.events.length;
    h.onNote!("stale note");
    h.onTodos!([{ content: "stale", status: "pending" }]);
    expect(s.events.length).toBe(countBefore);

    // onClose also cancels pending voice plans.
    expect((await s.call("voice.start")).result).toEqual({ ok: true });
    const h2 = s.vh();
    const p2 = h2.reviewPlan("# Plan 2");
    await until(() => s.of("plan.request").length === 2);
    const req2 = s.of("plan.request")[1];

    h2.events.onClose("closed");
    expect(await p2).toEqual({ decision: "reject", feedback: "Plan review was cancelled." });
    expect(s.of("plan.cancel")).toContainEqual({ id: req2.id });
    await s.call("voice.stop");
  });

  it("onNote emits text event with turnId 'voice' and persists the note in voiceTranscript", async () => {
    const s = setup();
    await s.call("voice.start");
    const h = s.vh();

    h.events.onText("explain Java", "user");
    const note = "## Java Overview\n\n- Object-oriented\n- Runs on the JVM";
    h.onNote!(note);
    h.events.onText("Java is an object-oriented language that runs on the JVM.", "model");

    expect(s.of("text")).toContainEqual({ text: note, turnId: "voice" });
    expect(s.of("voice.transcript")).toEqual([
      { text: "explain Java", role: "user" },
      { text: "Java is an object-oriented language that runs on the JVM.", role: "model" },
    ]);

    await s.call("voice.stop");
    const list = await s.sessions.list(s.cwd);
    expect(list).toHaveLength(1);
    const saved = await s.sessions.load(s.cwd, list[0].id);
    expect(saved.history).toEqual([
      { role: "user", via: "voice", parts: [{ type: "text", text: "explain Java" }] },
      { role: "model", parts: [{ type: "text", text: note }] },
      { role: "model", via: "voice", parts: [{ type: "text", text: "Java is an object-oriented language that runs on the JVM." }] },
    ]);
  });

  it("exit_plan_mode in voice mode emits plan.request and plan.reply resolves and switches mode", async () => {
    const s = setup();
    await s.call("mode.set", { mode: "plan" });
    await s.call("voice.start");
    const h = s.vh();

    const exitPlanTool = makeExitPlanModeTool({ modes: h.modes });
    const runPromise = exitPlanTool.run({ plan: "# Voice Plan\n1. Inspect files" }, { cwd: h.cwd, reviewPlan: h.reviewPlan });

    await until(() => s.of("plan.request").length === 1);
    const req = s.of("plan.request")[0];
    expect(req).toMatchObject({ turnId: "voice", plan: "# Voice Plan\n1. Inspect files" });

    expect((await s.call("plan.reply", { id: req.id, decision: "approve-auto-edit" })).result).toEqual({ ok: true });
    const toolOutput = await runPromise;
    expect(toolOutput).toContain(PLAN_APPROVED_TEXT);
    expect(s.modes.get()).toBe("auto-edit");
    expect(s.of("mode")).toContainEqual({ mode: "auto-edit", reason: "plan-approved" });

    await s.call("voice.stop");
  });

  it("todo_write returns remaining count and continuation instruction when todos are incomplete", async () => {
    const todosSeen: any[] = [];
    const incompleteSeen: boolean[] = [];
    const notesSeen: string[] = [];
    const tools = makeVoiceTools({
      onNote: (text) => notesSeen.push(text),
      onTodos: (todos) => todosSeen.push(todos),
      setIncompleteTodos: (hasIncomplete) => incompleteSeen.push(hasIncomplete),
    });
    const todoWrite = tools.find((t) => t.name === "todo_write")!;
    const displayNotes = tools.find((t) => t.name === "display_notes")!;

    const partial = [
      { content: "Draft module 1", status: "completed" as const },
      { content: "Draft module 2", status: "in_progress" as const },
      { content: "Build PDF", status: "pending" as const },
    ];
    const incompleteOut = await todoWrite.run({ todos: partial }, { cwd: "." });
    expect(incompleteOut).toBe(
      "Todos updated (1/3 completed, 2 remaining). Do NOT stop to reply to the user—call the next execution tool (such as create_pdf, write_file, or spawn_agent) right now.",
    );
    expect(todosSeen).toEqual([partial]);
    expect(incompleteSeen).toEqual([true]);

    const finished = partial.map((t) => ({ ...t, status: "completed" as const }));
    const completeOut = await todoWrite.run({ todos: finished }, { cwd: "." });
    expect(completeOut).toBe("Todos updated (3).");
    expect(incompleteSeen).toEqual([true, false]);

    await displayNotes.run({ title: "Java", markdown: "- JVM" }, { cwd: "." });
    expect(notesSeen).toEqual(["## Java\n\n- JVM"]);
    expect(VOICE_HINT).toContain("NO background execution after you speak");
  });
});
