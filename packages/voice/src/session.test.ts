import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ModeController, PLAN_BLOCKED_MESSAGE, Permissions, ToolRegistry, type Tool, type ToolContext } from "@coatcard/core";
import { LiveSession, liveOptionsFromEnv, type LiveOptions } from "./index.js";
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

describe("LiveSession plan mode, permissions, and taint", () => {
  it("advertises exit_plan_mode only in plan mode and mode change triggers fresh reconnect with updated tools/system", async () => {
    const modes = new ModeController("manual");
    const h = harness();
    const exitPlan: Tool = {
      name: "exit_plan_mode",
      description: "exit plan",
      risk: "read",
      schema: z.object({ plan: z.string() }),
      run: async () => "ok",
    };
    h.o.tools = new ToolRegistry([h.o.tools.get("echo")!, exitPlan]);
    h.o.permissions = new Permissions(async () => "allow", ["read"], { modes });
    h.o.system = () => `sys:${modes.get()}`;

    const s = await LiveSession.start(h.o);
    expect(h.connects).toHaveLength(1);
    expect(h.connects[0].system).toBe("sys:manual");
    expect(h.connects[0].tools.map((t) => t.name)).toEqual(["echo"]);

    // Calling exit_plan_mode outside plan mode is rejected
    h.connects[0].handlers.onToolCalls([{ id: "e1", name: "exit_plan_mode", args: { plan: "p" } }]);
    await tick();
    expect(h.sent.tool[0][0]).toMatchObject({ id: "e1", isError: true });
    expect(h.sent.tool[0][0].output).toContain("only available in plan mode");

    // Record a turn and set a resumption handle; switching modes must skip resumeHandle and send summary
    h.connects[0].handlers.onText("hello there", "user");
    h.connects[0].handlers.onResumeHandle("HANDLE_1");
    modes.set("plan");
    await tick();

    expect(h.connects).toHaveLength(2);
    expect(h.connects[1].system).toBe("sys:plan");
    expect(h.connects[1].tools.map((t) => t.name)).toEqual(["echo", "exit_plan_mode"]);
    expect(h.connects[1].resumeHandle).toBeUndefined();
    expect(h.sent.text.at(-1)).toContain("User: hello there");
    expect(h.events.onReconnect).toHaveBeenCalledWith(expect.objectContaining({ reason: "permission mode changed" }));

    s.close();
    modes.set("auto-edit");
    await tick();
    expect(h.connects).toHaveLength(2);
  });

  it("returns PLAN_BLOCKED_MESSAGE for write tools in plan mode instead of User denied this action.", async () => {
    const modes = new ModeController("plan");
    const ask = vi.fn(async () => "allow" as const);
    const h = harness();
    h.o.permissions = new Permissions(ask, ["read"], { modes });

    const s = await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([{ id: "w1", name: "echo", args: { x: 7 } }]);
    await tick();

    expect(ask).not.toHaveBeenCalled();
    expect(h.ran).not.toHaveBeenCalled();
    expect(h.events.onToolStatus).toHaveBeenCalledWith("echo", "error");
    expect(h.sent.tool[0][0]).toEqual({
      id: "w1",
      name: "echo",
      output: PLAN_BLOCKED_MESSAGE,
      isError: true,
    });
    s.close();
  });

  it("marks untrusted tools tainted and passes reviewPlan, markUntrusted, and trustedWorkspace in ctx to tool.run", async () => {
    const modes = new ModeController("allow-all");
    const permissions = new Permissions(async () => "allow", ["read"], { modes, trustedWorkspace: true });
    const markTaintedSpy = vi.spyOn(permissions, "markTainted");
    const reviewPlan = vi.fn(async () => ({ decision: "approve-auto-edit" as const }));
    const outerMarkUntrusted = vi.fn();

    let seenCtx: ToolContext | undefined;
    const inspectTool: Tool = {
      name: "inspect",
      description: "inspect ctx",
      risk: "read",
      schema: z.object({}),
      run: async (_args, ctx) => {
        seenCtx = ctx;
        await ctx.reviewPlan?.("my plan");
        ctx.markUntrusted?.("custom-source");
        return "inspected";
      },
    };
    const webTool: Tool = {
      name: "fetch_page",
      description: "untrusted tool",
      risk: "read",
      untrusted: true,
      schema: z.object({}),
      run: async () => "html",
    };

    const h = harness();
    h.o.tools = new ToolRegistry([inspectTool, webTool]);
    h.o.permissions = permissions;
    h.o.ctx = { cwd: ".", reviewPlan, markUntrusted: outerMarkUntrusted };

    const s = await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([
      { id: "c1", name: "inspect", args: {} },
      { id: "c2", name: "fetch_page", args: {} },
    ]);
    await tick();

    expect(seenCtx).toBeDefined();
    expect(seenCtx!.trustedWorkspace).toBe(true);
    expect(seenCtx!.reviewPlan).toBe(reviewPlan);
    expect(reviewPlan).toHaveBeenCalledWith("my plan");
    expect(outerMarkUntrusted).toHaveBeenCalledWith("custom-source");
    expect(outerMarkUntrusted).toHaveBeenCalledWith("fetch_page");
    expect(markTaintedSpy).toHaveBeenCalledWith("custom-source");
    expect(markTaintedSpy).toHaveBeenCalledWith("fetch_page");
    expect(permissions.isTainted()).toBe(true);
    expect(permissions.getTaintReasons()).toEqual(["custom-source", "fetch_page"]);
    s.close();
  });

  it("handles revise feedback and arg patches from permissions.decide", async () => {
    const seenArgs: unknown[] = [];
    const sendMail: Tool = {
      name: "send_mail",
      description: "send email",
      risk: "external",
      editable: ["theme"],
      schema: z.object({ theme: z.enum(["indigo", "emerald"]) }),
      run: async (args) => {
        seenArgs.push(args);
        return "sent";
      },
    };

    let call = 0;
    const h = harness();
    h.o.tools = new ToolRegistry([sendMail]);
    h.o.permissions = new Permissions(async () => {
      call++;
      if (call === 1) return { decision: "revise", feedback: { text: "shorten it", scope: "content" } };
      return { decision: "allow", patch: { theme: "emerald" } };
    });

    const s = await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([{ id: "r1", name: "send_mail", args: { theme: "indigo" } }]);
    await tick();
    expect(h.sent.tool[0][0].isError).toBeUndefined();
    expect(h.sent.tool[0][0].output).toContain("shorten it");
    expect(h.sent.tool[0][0].output).toContain("scope: content");
    expect(seenArgs).toHaveLength(0);

    h.connects[0].handlers.onToolCalls([{ id: "r2", name: "send_mail", args: { theme: "indigo" } }]);
    await tick();
    expect(seenArgs).toEqual([{ theme: "emerald" }]);
    expect(h.sent.tool[1][0].output).toContain("sent");
    expect(h.sent.tool[1][0].output).toContain("theme=emerald");
    s.close();
  });
});

describe("LiveSession todo auto-continue", () => {
  it("auto-continues on turnComplete when todos are incomplete after spoken promise and caps at 8", async () => {
    const h = harness();
    const todoWrite: Tool = {
      name: "todo_write",
      description: "todos",
      risk: "read",
      schema: z.object({ todos: z.array(z.object({ content: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })) }),
      run: async () => "updated",
    };
    h.o.tools = new ToolRegistry([h.o.tools.get("echo")!, todoWrite]);

    const s = await LiveSession.start(h.o);
    h.connects[0].handlers.onToolCalls([
      { id: "t1", name: "todo_write", args: { todos: [{ content: "step 1", status: "pending" }] } },
    ]);
    await tick();

    // Model speaks a promise without calling any execution tool -> auto-continues up to 8 times
    for (let i = 0; i < 10; i++) {
      h.connects[0].handlers.onText("Understood, I will now proceed.", "model");
      h.connects[0].handlers.onTurnComplete();
    }
    expect(h.sent.text).toHaveLength(8);
    expect(h.sent.text[0]).toContain("[System: Nothing runs in the background after you speak.");
    // Must not pollute user transcript
    const turns = (s as any).turns as { role: string; text: string }[];
    expect(turns.some((t) => t.role === "user" && t.text.includes("[System:"))).toBe(false);

    // User speech resets autoContinueCount, and even after an execution tool, a spoken promise still auto-continues
    h.connects[0].handlers.onText("keep going", "user");
    h.connects[0].handlers.onToolCalls([{ id: "e1", name: "echo", args: { x: 1 } }]);
    await tick();
    h.connects[0].handlers.onText("Moving on to the remaining items.", "model");
    h.connects[0].handlers.onTurnComplete();
    expect(h.sent.text).toHaveLength(9);

    // After an execution tool WITHOUT a spoken promise, it does not auto-continue
    h.connects[0].handlers.onToolCalls([{ id: "e2", name: "echo", args: { x: 2 } }]);
    await tick();
    h.connects[0].handlers.onText("Step 1 finished.", "model");
    h.connects[0].handlers.onTurnComplete();
    expect(h.sent.text).toHaveLength(9);
    s.close();
  });

  it("does not auto-continue when todos are completed or ask_user was called this turn", async () => {
    const h = harness();
    const todoWrite: Tool = {
      name: "todo_write",
      description: "todos",
      risk: "read",
      schema: z.object({ todos: z.array(z.object({ content: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })) }),
      run: async () => "updated",
    };
    const askUser: Tool = {
      name: "ask_user",
      description: "ask user",
      risk: "read",
      schema: z.object({ q: z.string() }),
      run: async () => "asked",
    };
    h.o.tools = new ToolRegistry([todoWrite, askUser]);

    const s = await LiveSession.start(h.o);
    s.setIncompleteTodos(true);

    // ask_user called this turn -> does not auto-continue
    h.connects[0].handlers.onToolCalls([{ id: "a1", name: "ask_user", args: { q: "which format?" } }]);
    await tick();
    h.connects[0].handlers.onText("Let me know and I will proceed.", "model");
    h.connects[0].handlers.onTurnComplete();
    expect(h.sent.text).toHaveLength(0);

    // All todos completed -> does not auto-continue
    h.connects[0].handlers.onToolCalls([
      { id: "t2", name: "todo_write", args: { todos: [{ content: "step 1", status: "completed" }] } },
    ]);
    await tick();
    h.connects[0].handlers.onText("All done, moving on.", "model");
    h.connects[0].handlers.onTurnComplete();
    expect(h.sent.text).toHaveLength(0);
    s.close();
  });
});
