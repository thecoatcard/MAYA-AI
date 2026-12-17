import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rpc, type TextAgentLike } from "./rpc.js";
import { TurnTracker } from "./turn.js";
import { Workspace } from "./workspace.js";
import { memorySessionStore, type SessionStore } from "./sessions.js";

type Event = { name: string; data: unknown };
const dirs: string[] = [];
const rpcs: Rpc[] = [];
afterEach(async () => {
  await Promise.all(rpcs.splice(0).map(rpc => rpc.shutdown()));
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
});

async function fixture(agent: TextAgentLike, sessions?: SessionStore) {
  const cwd = await mkdtemp(join(tmpdir(), "coatcard-run-fixture-"));
  dirs.push(cwd);
  const events: Event[] = [];
  const rpc = new Rpc({
    workspace: new Workspace({ cwd }),
    sessions,
    env: { COATCARD_USER_DATA: cwd },
    makeAgent: () => agent,
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (name, data) => events.push({ name, data }));
  rpcs.push(rpc);
  const only = (name: string) => events.filter(e => e.name === name).map(e => e.data);
  const send = () => rpc.handle({ id: 1, method: "chat.send", params: { text: "Summarize this fixture" } });
  return { events, only, send, rpc };
}

describe("chat run outcomes", () => {
  it("reports malformed provider replies as owned failures, then allows the next queued turn", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new Error("Malformed model reply"), { code: "MALFORMED_FUNCTION_CALL", requestId: "support-fixture-4" });
    const send = vi.fn<TextAgentLike["send"]>().mockRejectedValueOnce(error).mockResolvedValueOnce("Fixture summary");
    const view = await fixture({ send });
    await view.send();
    await vi.waitFor(() => expect(view.only("chat.done")).toHaveLength(1));
    const start = view.only("turn.start")[0] as { turnId: string; sessionId: string };
    expect(start.turnId).toBeTruthy();
    expect(start.sessionId).toBeTruthy();
    const owner = { turnId: start.turnId, sessionId: start.sessionId };
    expect(view.only("error")).toEqual([expect.objectContaining({ ...owner, error: expect.objectContaining({ requestId: "support-fixture-4" }) })]);
    expect(view.only("turn.end")).toEqual([expect.objectContaining({ ...owner, outcome: "failed" })]);
    expect(view.only("chat.done")).toEqual([{ ...owner, outcome: "failed" }]);
    expect(view.events.findIndex(e => e.name === "error")).toBeLessThan(view.events.findIndex(e => e.name === "turn.end"));
    await view.send();
    await vi.waitFor(() => expect(view.only("chat.done")).toHaveLength(2));
    expect(view.only("chat.done")[1]).toMatchObject({ sessionId: start.sessionId, outcome: "completed" });
    expect(view.only("chat.done")[1]).not.toMatchObject({ turnId: start.turnId });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("reports a user stop as cancelled even when the agent returns a resolved partial reply", async () => {
    let finish!: (s: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const stop = vi.fn(() => finish(""));
    const view = await fixture({ send: () => pending, abort: stop });
    await view.send();
    await vi.waitFor(() => expect(view.only("turn.start")).toHaveLength(1));
    await view.rpc.handle({ id: 2, method: "chat.abort" });
    await vi.waitFor(() => expect(view.only("chat.done")).toHaveLength(1));
    const start = view.only("turn.start")[0] as { turnId: string; sessionId: string };
    expect(view.only("chat.done")).toEqual([{ turnId: start.turnId, sessionId: start.sessionId, outcome: "cancelled" }]);
    expect(view.only("turn.end")[0]).toMatchObject({ turnId: start.turnId, outcome: "cancelled" });
    expect(view.only("error")).toEqual([]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("does not relabel a completed reply if Stop arrives while it is being saved", async () => {
    const sessions = memorySessionStore();
    let release!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    const save = vi.fn<SessionStore["save"]>(async (...args) => {
      await saving;
      return sessions.save(...args);
    });
    const stop = vi.fn();
    const agent: TextAgentLike = {
      history: [{ role: "user", parts: [{ type: "text", text: "Fixture" }] }],
      send: async () => "Complete",
      abort: stop,
    };
    const view = await fixture(agent, { ...sessions, save });
    try {
      await view.send();
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      await view.rpc.handle({ id: 2, method: "chat.abort" });
      expect(stop).not.toHaveBeenCalled();
      expect(view.only("chat.done")).toEqual([]);
    } finally { release(); }
    await vi.waitFor(() => expect(view.only("chat.done")).toHaveLength(1));
    expect(view.only("chat.done")[0]).toMatchObject({ outcome: "completed" });
  });

  it("closes unfinished steps without inventing results and emits one terminal event", () => {
    const events: Event[] = [];
    const turn = new TurnTracker("turn-a", (name, data) => events.push({ name, data }), () => 10, "session-a");
    turn.toolStart("make_notes", {}, "one");
    turn.toolEnd("make_notes", {}, { ok: true, ms: 1 }, "one");
    turn.toolStart("save_notes", {}, "two");
    turn.thought("Finishing", false);
    turn.markCancelled();
    turn.end("completed");
    turn.end("failed");
    turn.toolEnd("save_notes", {}, { ok: true, ms: 1 }, "two");
    expect(events.filter(e => e.name === "turn.end").map(e => e.data)).toEqual([
      expect.objectContaining({ turnId: "turn-a", sessionId: "session-a", outcome: "cancelled" }),
    ]);
    expect(events.filter(e => e.name === "step").at(-1)?.data).toMatchObject({ id: "two", status: "unreported" });
  });
});
