import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Permissions, ToolRegistry, type Tool } from "@coatcard/core";
import { LiveSession, liveOptionsFromEnv, type LiveOptions, type LivePilotGuard } from "./index.js";
import type { ConnectArgs, LiveTransport, ToolResp } from "./transport.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

function harness(opts: { failConnect?: (a: ConnectArgs, n: number) => unknown; keys?: string[]; models?: string[]; allow?: boolean } = {}) {
  const connects: ConnectArgs[] = [];
  const sent = { audio: [] as Uint8Array[], text: [] as string[], tool: [] as ToolResp[][] };
  let closedTransports = 0;
  const transport = async (a: ConnectArgs): Promise<LiveTransport> => {
    connects.push(a);
    const err = opts.failConnect?.(a, connects.length);
    if (err) throw err;
    return {
      sendAudio: (b) => void sent.audio.push(b),
      sendText: (t) => void sent.text.push(t),
      sendToolResponses: (r) => void sent.tool.push(r),
      close: () => void closedTransports++,
    };
  };
  const ran = vi.fn(async (a: { x: number }) => `got ${a.x}`);
  const tool: Tool = { name: "echo", description: "d", risk: "write", schema: z.object({ x: z.number() }), run: ran };
  const events = {
    onAudio: vi.fn(), onText: vi.fn(), onInterrupted: vi.fn(), onToolStatus: vi.fn(), onReconnect: vi.fn(), onClose: vi.fn(),
  };
  const o: LiveOptions = {
    keys: opts.keys ?? ["k1", "k2"], models: opts.models ?? ["m1", "m2"], system: "sys",
    tools: new ToolRegistry([tool]), permissions: new Permissions(async () => (opts.allow === false ? "deny" : "allow")),
    ctx: { cwd: "." }, events, transport, reconnectAfterMs: 0, maxWaitMs: 0,
  };
  return { o, events, connects, sent, ran, closed: () => closedTransports };
}

describe("LiveSession", () => {
  it("reports a cold-start failure without waiting for a cooling slot", async () => {
    const h = harness({
      keys: ["k1"], models: ["m1"],
      failConnect: (_args, n) => n === 1 ? { status: 503, message: "UNAVAILABLE" } : undefined,
    });
    let elapsed = 0;
    h.o.maxWaitMs = 30_000;
    h.o.now = () => elapsed;
    h.o.sleep = vi.fn(async ms => { elapsed += ms; });
    const connect = h.o.transport!;
    h.o.transport = async args => {
      elapsed += 120;
      return connect(args);
    };
    await expect(LiveSession.start(h.o)).rejects.toThrow("Could not open a Gemini Live session");
    expect(h.o.sleep).not.toHaveBeenCalled();
    expect(h.connects).toHaveLength(1);
    expect(elapsed).toBe(120);
    expect(h.sent.audio).toHaveLength(0);
    expect(h.events.onClose).not.toHaveBeenCalled();
  });

  it("still waits for a cooling slot during an established-session reconnect", async () => {
    const h = harness({ keys: ["k1"], models: ["m1"] });
    let elapsed = 0;
    h.o.now = () => elapsed;
    h.o.maxWaitMs = 30_000;
    h.o.sleep = vi.fn(async ms => { elapsed += ms; });
    const live = await LiveSession.start(h.o);
    h.connects[0].handlers.onClose("network disconnected");
    await tick();
    expect(h.o.sleep).toHaveBeenCalledWith(10_000);
    expect(h.connects).toHaveLength(2);
    expect(h.closed()).toBe(1);
    live.close();
    expect(h.closed()).toBe(2);
  });

  it("forwards audio/text and events", async () => {
    const h = harness();
    const s = await LiveSession.start(h.o);
    s.sendAudio(new Uint8Array([1]));
    s.sendText("hi");
    expect(h.sent.audio).toHaveLength(1);
    expect(h.sent.text).toEqual(["hi"]);
    expect(h.connects[0].tools[0].name).toBe("echo");
    h.connects[0].handlers.onAudio(new Uint8Array([2]));
    h.connects[0].handlers.onText("yo", "model");
    h.connects[0].handlers.onInterrupted();
    expect(h.events.onAudio).toHaveBeenCalled();
    expect(h.events.onText).toHaveBeenCalledWith("yo", "model");
    expect(h.events.onInterrupted).toHaveBeenCalled();
  });

  it("runs tool calls and answers; reports denial", async () => {
    const h = harness();
    await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([{ id: "1", name: "echo", args: { x: 3 } }, { id: "2", name: "echo", args: { x: "bad" } }]);
    await tick();
    expect(h.sent.tool[0][0]).toMatchObject({ id: "1", output: "got 3" });
    expect(h.sent.tool[0][1].isError).toBe(true);
    expect(h.events.onToolStatus).toHaveBeenCalledWith("echo", "done");

    const d = harness({ allow: false });
    await LiveSession.start(d.o);
    d.connects[0].handlers.onToolCalls([{ id: "1", name: "echo", args: { x: 1 } }]);
    await tick();
    expect(d.ran).not.toHaveBeenCalled();
    expect(d.sent.tool[0][0]).toMatchObject({ isError: true, output: "User denied this action." });
    expect(d.events.onToolStatus).toHaveBeenCalledWith("echo", "denied");
  });

  it("holds a write until its permission resolves, then returns the original call ID", async () => {
    const h = harness();
    let approve!: (value: "allow") => void;
    const pending = new Promise<"allow">((resolve) => { approve = resolve; });
    const ask = vi.fn(() => pending);
    h.o.permissions = new Permissions(ask);
    const s = await LiveSession.start(h.o);
    try {
      h.connects[0].handlers.onToolCalls([{ id: "pending-write", name: "echo", args: { x: 11 } }]);
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      expect(h.ran).not.toHaveBeenCalled();
      expect(h.sent.tool).toEqual([]);
      expect(h.events.onToolStatus).not.toHaveBeenCalledWith("echo", "run");

      approve("allow");
      await vi.waitFor(() => expect(h.sent.tool).toEqual([[{
        id: "pending-write", name: "echo", output: "got 11",
      }]]));
      expect(h.ran).toHaveBeenCalledExactlyOnceWith({ x: 11 }, { cwd: "." });
      expect(h.events.onToolStatus.mock.calls).toEqual([["echo", "run"], ["echo", "done"]]);
    } finally {
      approve("allow");
      s.close();
    }
  });

  it("advertises only pilot tools and never falls back to a legacy write", async () => {
    const h = harness();
    const spec = { ...h.o.tools.get("echo")!, name: "pilot_read" };
    const execute = vi.fn(async () => ({ id: "wrong-id", name: "wrong-name", output: "test content" }));
    h.o.pilotTools = { tools: new ToolRegistry([spec]), execute };
    const s = await LiveSession.start(h.o);
    try {
      expect(h.connects[0].tools.map((tool) => tool.name)).toEqual(["pilot_read"]);
      h.connects[0].handlers.onToolCalls([
        { id: "legacy", name: "echo", args: { x: 1 } },
        { id: "pilot", name: "pilot_read", args: { x: 1 } },
      ]);
      await vi.waitFor(() => expect(h.sent.tool).toEqual([[
        { id: "legacy", name: "echo", output: "Tool unavailable in the workspace pilot.", isError: true },
        { id: "pilot", name: "pilot_read", output: "test content" },
      ]]));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(h.ran).not.toHaveBeenCalled();
    } finally {
      s.close();
    }
  });

  it.each(["reconnect", "close", "parent cancel"] as const)(
    "invalidates pending pilot approval before an old connection can act: %s",
    async (scenario) => {
      const h = harness({ keys: ["k1"], models: ["m1"] });
      const parent = new AbortController();
      h.o.ctx.signal = parent.signal;
      let resolveApproval!: () => void;
      const approval = new Promise<void>((resolve) => { resolveApproval = resolve; });
      let resolveOldObserved!: () => void;
      const oldObserved = new Promise<void>((resolve) => { resolveOldObserved = resolve; });
      const effect = vi.fn();
      let oldGuard: LivePilotGuard | undefined;
      const tools = new ToolRegistry([{ ...h.o.tools.get("echo")!, name: "pilot_edit" }]);
      const execute: NonNullable<LiveOptions["pilotTools"]>["execute"] = async (c, guard) => {
        if (c.id === "old") {
          oldGuard = guard;
          await approval;
          // The real host and executor must both honour this guard. This fake models the effect boundary.
          if (guard.isCurrent()) effect(c.id);
          resolveOldObserved();
        } else if (guard.isCurrent()) effect(c.id);
        return { id: c.id, name: c.name, output: "fake result" };
      };
      const exec = vi.fn(execute);
      h.o.pilotTools = { tools, execute: exec };
      const s = await LiveSession.start(h.o);
      try {
        const original = h.connects[0].handlers;
        original.onToolCalls([
          { id: "old", name: "pilot_edit", args: { x: 1 } },
          { id: "queued-old", name: "pilot_edit", args: { x: 2 } },
        ]);
        expect(oldGuard?.isCurrent()).toBe(true);
        if (scenario === "reconnect") original.onGoAway();
        else if (scenario === "close") s.close();
        else parent.abort();
        expect(oldGuard?.signal.aborted).toBe(true);
        expect(oldGuard?.isCurrent()).toBe(false);
        resolveApproval();
        await oldObserved;
        // Let Voice unwind its await before checking the outgoing responses.
        await Promise.resolve();
        expect(h.sent.tool).toEqual([]);
        expect(effect).not.toHaveBeenCalled();
        expect(exec).toHaveBeenCalledTimes(1);
        expect(h.ran).not.toHaveBeenCalled();

        if (scenario === "reconnect") {
          await vi.waitFor(() => expect(h.events.onReconnect).toHaveBeenCalledTimes(1));
          original.onToolCalls([{ id: "late-old", name: "pilot_edit", args: { x: 3 } }]);
          h.connects[1].handlers.onToolCalls([{ id: "fresh", name: "pilot_edit", args: { x: 4 } }]);
          await vi.waitFor(() => expect(h.sent.tool).toEqual([[
            { id: "fresh", name: "pilot_edit", output: "fake result" },
          ]]));
          expect(effect.mock.calls).toEqual([["fresh"]]);
          expect(exec).toHaveBeenCalledTimes(2);
          expect(exec.mock.calls[1][1]).not.toBe(oldGuard);
        }
      } finally {
        resolveApproval();
        s.close();
      }
    },
  );

  it("fails over on quota at start, then mid-session with summary", async () => {
    const h = harness({ failConnect: (_a, n) => (n === 1 ? { status: 429, message: "quota" } : undefined) });
    const s = await LiveSession.start(h.o);
    expect(h.connects.map((c) => `${c.model}/${c.key}`)).toEqual(["m1/k1", "m1/k2"]);
    h.connects[1].handlers.onText("what is two plus two", "user");
    h.connects[1].handlers.onText("four", "model");
    h.connects[1].handlers.onError({ status: 429, message: "RESOURCE_EXHAUSTED" });
    await tick();
    expect(h.connects).toHaveLength(3);
    expect(h.connects[2].model).toBe("m2");
    expect(h.events.onReconnect).toHaveBeenCalledWith(expect.objectContaining({ from: "m1#2", to: "m2#2" }));
    expect(h.sent.text.at(-1)).toContain("User: what is two plus two");
    expect(h.sent.text.at(-1)).toContain("You: four");
    expect(h.closed()).toBe(1);
    expect(h.events.onClose).not.toHaveBeenCalled();
    s.sendText("x");
    expect(h.sent.text.at(-1)).toBe("x");
  });

  it("uses resumption handle on goAway for same model", async () => {
    const h = harness({ keys: ["k1"], models: ["m1"] });
    await LiveSession.start(h.o);
    h.connects[0].handlers.onResumeHandle("H");
    h.connects[0].handlers.onGoAway();
    await tick();
    expect(h.connects[1].resumeHandle).toBe("H");
    expect(h.events.onReconnect).toHaveBeenCalled();
  });

  it("proactive reconnect timer", async () => {
    const h = harness({ keys: ["k1"], models: ["m1"] });
    h.o.reconnectAfterMs = 10;
    const s = await LiveSession.start(h.o);
    await new Promise((r) => setTimeout(r, 40));
    expect(h.connects.length).toBeGreaterThan(1);
    s.close();
  });

  it("onClose when exhausted; close() closes", async () => {
    const h = harness({ keys: ["k1"], models: ["m1"] });
    await LiveSession.start(h.o);
    h.connects[0].handlers.onError({ status: 401, message: "UNAUTHENTICATED" });
    await tick();
    expect(h.events.onClose).toHaveBeenCalledTimes(1);

    const h2 = harness();
    const s = await LiveSession.start(h2.o);
    s.close();
    s.close();
    expect(h2.events.onClose).toHaveBeenCalledWith("closed");
    expect(h2.events.onClose).toHaveBeenCalledTimes(1);
  });

  it("liveOptionsFromEnv", () => {
    expect(liveOptionsFromEnv({ GEMINI_API_KEY: "a" } as any)).toEqual({ keys: ["a"], models: ["gemini-3.8-live", "gemini-3.8-live-extended-thinking"] });
    expect(liveOptionsFromEnv({ GEMINI_API_KEYS: "a, b", COATCARD_LIVE_MODELS: "x" } as any)).toEqual({ keys: ["a", "b"], models: ["x"] });
  });
});

describe("LiveSession hardening", () => {
  it("a failure arriving while a reconnect is in flight is not lost", async () => {
    const h = harness({ keys: ["k1"], models: ["m1", "m2"] });
    // First reconnect's transport dies as soon as it is created (before connect() returns).
    const orig = h.o.transport!;
    let n = 0;
    h.o.transport = async (a) => {
      const t = await orig(a);
      if (++n === 2) queueMicrotask(() => a.handlers.onError(new Error("dead on arrival")));
      return t;
    };
    const s = await LiveSession.start(h.o);
    h.connects[0].handlers.onError(new Error("first drop"));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.events.onClose).not.toHaveBeenCalled();
    expect(h.connects.length).toBeGreaterThanOrEqual(3); // initial + dead-on-arrival + the recovery
    s.close();
  });

  it("close() is idempotent and closes the transport once", async () => {
    const h = harness();
    const s = await LiveSession.start(h.o);
    s.close(); s.close(); s.close();
    expect(h.events.onClose).toHaveBeenCalledTimes(1);
    expect(h.closed()).toBe(1);
    s.sendAudio(new Uint8Array([1])); // no throw after close
  });

  it("a connect that never resolves times out and the next slot is tried; a late transport is closed", async () => {
    const h = harness({ keys: ["k1"], models: ["m1", "m2"] });
    let late: ((t: LiveTransport) => void) | undefined;
    const real = h.o.transport!;
    let n = 0;
    h.o.transport = (a) => (++n === 1 ? new Promise<LiveTransport>((r) => (late = r)) : real(a));
    h.o.connectTimeoutMs = 20;
    const s = await LiveSession.start(h.o);
    expect(h.connects.at(-1)!.model).toBe("m2");
    await tick();
    late!({ sendAudio() {}, sendText() {}, sendToolResponses() {}, close: () => h.o.events.onToolStatus?.("late-closed", "done") });
    await tick();
    expect(h.events.onToolStatus).toHaveBeenCalledWith("late-closed", "done");
    s.close();
  });

  it("transcript buffer stays bounded", async () => {
    const h = harness();
    const s = await LiveSession.start(h.o);
    for (let i = 0; i < 5000; i++) h.connects[0].handlers.onText("blah blah blah ", "model");
    s.close();
    const turns = (s as any).turns as { text: string }[];
    expect(turns.reduce((n, t) => n + t.text.length, 0)).toBeLessThanOrEqual(2000 * 20);
    expect(turns[0].text.length).toBeLessThanOrEqual(2000);
  });

  it("redacts keys from tool errors and close reasons", async () => {
    const h = harness({ keys: ["k1"], models: ["m1"] });
    h.o.tools.get("echo")!.run = async () => { throw new Error("fail ?key=AIzaSyA1234567890abcdefghijklmnopqrstu"); };
    await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([{ id: "1", name: "echo", args: { x: 1 } }]);
    await tick();
    expect(JSON.stringify(h.sent.tool)).not.toContain("AIza");
  });
});
