import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, ModeController, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "./index.js";

const echo: Tool = { name: "echo", description: "", risk: "write", schema: z.object({ s: z.string() }), run: async ({ s }) => `got ${s}` };

function fake(): ModelProvider {
  let n = 0;
  return {
    async generate({ messages }): Promise<Message> {
      if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "1", name: "echo", args: { s: "hi" } }] };
      const last = messages.at(-1)!.parts[0] as any;
      return { role: "model", parts: [{ type: "text", text: `done:${last.output}` }] };
    },
  };
}
const mk = (allow: boolean) =>
  new Agent({ model: fake(), tools: new ToolRegistry([echo]), permissions: new Permissions(async () => (allow ? "allow" : "deny")), system: "", ctx: { cwd: "." } });

describe("agent loop", () => {
  it("applies host tool scope before review", async () => {
    const run = vi.fn(echo.run);
    const ask = vi.fn(async () => "allow" as const);
    const agent = new Agent({ model: fake(), tools: new ToolRegistry([{ ...echo, run }]),
      permissions: new Permissions(ask), system: "", ctx: { cwd: "." } });
    expect(await agent.send("request", { validateTool: name => name === "echo" ? "Outside this task." : undefined })).toBe("done:Outside this task.");
    expect(ask).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("runs a permitted tool and finishes", async () => expect(await mk(true).send("x")).toBe("done:got hi"));
  it("reports denial to the model", async () => expect(await mk(false).send("x")).toBe("done:User denied this action."));

});

describe("authorized checklist execution", () => {
  const call = (id: string, name: string, args: unknown): Message => ({ role: "model", parts: [{ type: "call", id, name, args }] });
  const words = (text: string): Message => ({ role: "model", parts: [{ type: "text", text }] });
  const items = (length: number, done = 0) => Array.from({ length }, (_, i) => ({
    content: "Step " + (i + 1), status: i < done ? "completed" as const : "pending" as const,
  }));

  it("executes ten steps in one request, ignores premature replies, and reports completion once", async () => {
    const run = vi.fn(echo.run);
    const speech = vi.fn();
    const completed = vi.fn();
    const progress = vi.fn();
    const turns = [call("start", "todo_write", { todos: items(10) })];
    for (let i = 1; i <= 10; i++) {
      turns.push(call("work-" + i, "echo", { s: String(i) }), call("check-" + i, "todo_write", { todos: items(10, i) }),
        words(i < 10 ? "Ready for the next step whenever you are." : "The update is done."));
    }
    const seen: string[] = [];
    const agent = new Agent({
      model: { async generate(req) { seen.push(req.system); return turns.shift()!; } },
      tools: new ToolRegistry([{ ...echo, run }]),
      permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: ".", progress }, onText: speech,
    });
    expect(await agent.send("Implement the ten-step plan", { finishChecklist: "new", onChecklistComplete: completed })).toContain("10 of 10");
    expect(completed).toHaveBeenCalledExactlyOnceWith(10);
    expect(run.mock.calls.map(([args]) => args.s)).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 1)));
    expect(speech).toHaveBeenCalledOnce();
    expect(progress.mock.calls.filter(call => call[0] === "continuing-checklist")).toHaveLength(9);
    expect(seen.some(system => system.includes("Host checkpoint: 9 of 10"))).toBe(true);
    expect(agent.history.flatMap(m => m.parts).some(p => p.type === "text" && p.text.startsWith("Ready for"))).toBe(false);
  });

  it("does not continue after a denied effect or accept a shortened checklist as completion", async () => {
    const run = vi.fn(echo.run);
    const paused = vi.fn();
    const turns = [call("todo", "todo_write", { todos: items(3) }), call("try", "echo", { s: "write" }),
      call("invalid", "todo_write", { todos: items(1, 1) }), words("All done.")];
    const generate = vi.fn(async () => turns.shift()!);
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry([{ ...echo, run }]),
      permissions: new Permissions(async () => "deny"), system: "", ctx: { cwd: "." } });
    expect(await agent.send("Start the plan", { finishChecklist: "new", onChecklistPaused: paused })).toContain("0 of 3");
    expect(agent.todos).toHaveLength(3);
    expect(run).not.toHaveBeenCalled();
    expect(paused).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it("pauses when the model repeatedly stops without further work, leaving pending steps", async () => {
    const pauses = vi.fn();
    const turns = [call("todo", "todo_write", { todos: items(2) }), words("Ready whenever you are."), words("Ready whenever you are.")];
    const generate = vi.fn(async () => turns.shift()!);
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "deny"), system: "", ctx: { cwd: "." } });
    expect(await agent.send("Start now", { finishChecklist: "new", onChecklistPaused: pauses })).toContain("0 of 2");
    expect(pauses).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("honors Stop at a continuation boundary without starting another step", async () => {
    const run = vi.fn(echo.run);
    const complete = vi.fn();
    const turns = [call("todo", "todo_write", { todos: items(2) }), call("first", "echo", { s: "1" }),
      call("updated", "todo_write", { todos: items(2, 1) }), words("Ready for the next step."),
      call("second", "echo", { s: "2" })];
    const generate = vi.fn(async () => turns.shift()!);
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry([{ ...echo, run }]),
      permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: ".", progress: phase => {
        if (phase === "continuing-checklist") agent.abort();
      } } });
    await expect(agent.send("Start the plan", { finishChecklist: "new", onChecklistComplete: complete })).rejects.toThrow();
    expect(run).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
    expect(agent.todos.map(t => t.status)).toEqual(["completed", "pending"]);
  });

  it("waits for plan-mode approval before continuing the saved checklist", async () => {
    const run = vi.fn(echo.run);
    const modes = new ModeController("plan");
    let decide!: () => void;
    const review = vi.fn(() => new Promise<void>(r => { decide = r; }));
    const turns = [
      call("plan", "todo_write", { todos: items(2) }),
      call("approval", "exit_plan_mode", {}),
      words("The plan is ready."),
      call("first", "echo", { s: "1" }),
      call("progress", "todo_write", { todos: items(2, 1) }),
      words("Ready for step 2."),
      call("second", "echo", { s: "2" }),
      call("finish", "todo_write", { todos: items(2, 2) }),
      words("All changes are finished."),
    ];
    const agent = new Agent({
      model: { async generate() { return turns.shift()!; } },
      tools: new ToolRegistry([{ ...echo, run }, { name: "exit_plan_mode", description: "Mock plan approval",
        schema: z.object({}), risk: "read", async run() {
          await review();
          modes.set("manual", "plan-approved");
          return "Approved";
        } }]),
      permissions: new Permissions(async () => "allow", ["read"], { modes }), system: "", ctx: { cwd: "." },
    });
    const result = agent.send("Plan and execute", { finishChecklist: "new" });
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    expect(run).not.toHaveBeenCalled();
    decide();
    expect(await result).toContain("2 of 2");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not auto-run a plan-only request", async () => {
    const turns = [call("todo", "todo_write", { todos: items(2) }), words("Here is the plan.")];
    const generate = vi.fn(async () => turns.shift()!);
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry([]),
      permissions: new Permissions(async () => "deny"), system: "", ctx: { cwd: "." } });
    expect(await agent.send("Make a plan only")).toBe("Here is the plan.");
    expect(generate).toHaveBeenCalledTimes(2);
  });
});

describe("agent streaming", () => {
  it("uses stream() when onDelta is given, and skips onText", async () => {
    const model: ModelProvider = {
      generate: async () => { throw new Error("no"); },
      stream: async (_r, onDelta) => { onDelta({ type: "text", text: "he" }); onDelta({ type: "text", text: "llo" }); return { role: "model", parts: [{ type: "text", text: "hello" }] }; },
    };
    const got: string[] = []; let texts = 0;
    const a = new Agent({ model, tools: new ToolRegistry([]), permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: "." }, onDelta: (d) => d.type === "text" && got.push(d.text), onText: () => texts++ });
    expect(await a.send("x")).toBe("hello");
    expect(got.join("")).toBe("hello");
    expect(texts).toBe(0);
  });
});

describe("tool execution contract", () => {
  function calls(parts: Extract<Message["parts"][number], { type: "call" }>[]): ModelProvider {
    let sent = false;
    return { async generate() {
      if (sent) return { role: "model", parts: [{ type: "text", text: "finished" }] };
      sent = true;
      return { role: "model", parts };
    } };
  }

  it("previews and approves original arguments, reports amended execution", async () => {
    const events: unknown[] = [];
    const original = { s: "hi", theme: "slate", accent: "#112233" };
    const amended = { s: "hi", theme: "indigo" };
    const tool: Tool = {
      ...echo,
      schema: z.object({ s: z.string(), theme: z.string(), accent: z.string().optional() }),
      editable: ["theme", "accent"],
      preview: async (args) => {
        events.push(["preview", args]);
        return { kind: "email", to: "fixture@example.invalid", subject: "preview", text: "fixture" };
      },
      touches: ({ theme }) => [`${theme}.txt`],
      run: async (args, ctx) => {
        events.push(["execute", args]);
        ctx.onOutput?.({ stream: "stdout", text: "chunk" });
        return "done";
      },
    };
    const agent = new Agent({
      model: calls([{ type: "call", id: "w", name: "echo", args: original }]),
      tools: new ToolRegistry([tool]), system: "",
      permissions: new Permissions(async (_tool, args, preview) => {
        events.push(["approval", args, preview?.subject]);
        return { decision: "allow", patch: { theme: "indigo" } };
      }),
      ctx: { cwd: ".", onOutput: (chunk, id) => events.push(["output", chunk.text, id]) },
      onToolStart: (name, args, id) => events.push(["start", name, args, id]),
      onTool: (name, args, status, id) => events.push([status, name, args, id]),
      onToolEnd: (name, args, info, id) => events.push(["end", name, args, info.ok, info.approvedBy, id]),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(events).toEqual([
      ["start", "echo", original, "w"], ["preview", original], ["approval", original, "preview"],
      ["run", "echo", amended, "w"], ["execute", amended],
      ["output", "chunk", "w"], ["end", "echo", original, true, "user", "w"],
    ]);
    expect(agent.history.flatMap((m) => m.parts)).toContainEqual({
      type: "result", id: "w", name: "echo", output: "done\n[Approved with the user's edits; final theme=indigo.]",
    });
  });

  it("returns revision feedback as a non-error without running", async () => {
    const ran: string[] = [];
    const ends: unknown[] = [];
    const agent = new Agent({
      model: calls([{ type: "call", id: "r", name: "echo", args: { s: "hi" } }]),
      tools: new ToolRegistry([{ ...echo, touches: () => ["test.txt"], run: async () => { ran.push("tool"); return ""; } }]),
      permissions: new Permissions(async () => ({ decision: "revise", feedback: { text: "shorter", scope: "content" } })),
      system: "", ctx: { cwd: "." },
      onToolEnd: (_name, _args, info) => ends.push(info),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(ran).toEqual([]);
    expect(ends).toEqual([expect.objectContaining({ ok: true, revised: true, feedback: "shorter" })]);
    const result = agent.history.flatMap((m) => m.parts).find((p) => p.type === "result");
    expect(result).toMatchObject({ type: "result", output: expect.stringContaining('scope: content): "shorter"') });
    expect(result).not.toHaveProperty("isError");
  });

  it("reports tool failure after approval without losing the approval receipt", async () => {
    const ends: unknown[] = [];
    const agent = new Agent({
      model: calls([{ type: "call", id: "e", name: "echo", args: { s: "hi" } }]),
      tools: new ToolRegistry([{ ...echo, run: async () => { throw new Error("fixture failure"); } }]),
      permissions: new Permissions(async () => "allow"), system: "", ctx: { cwd: "." },
      onToolEnd: (_name, _args, info) => ends.push(info),
    });
    await expect(agent.send("do work")).resolves.toBe("finished");
    expect(ends).toEqual([expect.objectContaining({ ok: false, error: "fixture failure", approvedBy: "user" })]);
  });
});
