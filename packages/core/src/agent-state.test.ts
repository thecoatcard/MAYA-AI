import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent } from "./agent.js";
import { Permissions } from "./permissions.js";
import { ToolRegistry } from "./registry.js";
import type { Message, ModelProvider, Part, Tool } from "./types.js";

const msg = (text: string, fields: Partial<Message> = {}): Message => ({ role: "model", parts: [{ type: "text", text }], ...fields });
const call = (id: string, name: string, args: Record<string, unknown> = {}): Part => ({ type: "call", id, name, args });
const commands = (...parts: Part[]): Message => ({ role: "model", parts });
const settings = (model: ModelProvider) => ({ model, tools: new ToolRegistry(), permissions: new Permissions(async () => "allow", ["read"]), system: "", ctx: { cwd: "." } });

describe("agent delivery, accounting and parallel history", () => {
  it.each([false, true])("stops a malformed provider turn before any tool dispatch, without replay (stream=%s)", async (streaming) => {
    const outcome = msg("", { parts: [call("proposed", "fixture-read")], usage: { inputTokens: 5 }, finishReason: "MALFORMED_FUNCTION_CALL" });
    const generate = vi.fn<ModelProvider["generate"]>(async () => outcome);
    const stream = vi.fn<NonNullable<ModelProvider["stream"]>>(async (_r, onDelta) => {
      onDelta({ type: "text", text: "Abandoned fragment" });
      return outcome;
    });
    const run = vi.fn(async () => "should not be called");
    const tool: Tool = { name: "fixture-read", description: "mock only", risk: "read", schema: z.object({}), run };
    const onDelta = vi.fn();
    const onUsage = vi.fn();
    const a = new Agent({ ...settings({ generate, ...(streaming ? { stream } : {}) }), tools: new ToolRegistry([tool]), onDelta, onUsage });
    await expect(a.send("work")).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL" });
    expect(streaming ? stream : generate).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(a.history.flatMap(m => m.parts).some(p => p.type === "call")).toBe(false);
    expect(onUsage.mock.calls.map(([u]) => u)).toEqual([{ inputTokens: 5 }]);
    if (streaming) expect(onDelta.mock.calls.at(-1)).toEqual([{ type: "reset" }]);
  });

  it("classifies an explicit unusable response, discards fragments, and accounts once without replay", async () => {
    const onUsage = vi.fn();
    const onDelta = vi.fn();
    const stream = vi.fn<NonNullable<ModelProvider["stream"]>>(async (_req, delta) => {
      delta({ type: "text", text: "Invalid draft fragment" });
      return msg("", { parts: [], finishReason: "MALFORMED_RESPONSE", usage: { inputTokens: 9 } });
    });
    const a = new Agent({ ...settings({ stream, generate: async () => msg("unused") }), onUsage, onDelta });
    await expect(a.send("fixture")).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
    expect(stream).toHaveBeenCalledOnce();
    expect(onDelta.mock.calls.at(-1)).toEqual([{ type: "reset" }]);
    expect(onUsage.mock.calls.map(([usage]) => usage)).toEqual([{ inputTokens: 9 }]);
    expect(a.history.some(m => m.role === "model")).toBe(false);
  });

  it("TX19 forwards observed stream interruption separately and ignores callbacks after the attempt settled", async () => {
    const onUsage = vi.fn();
    let late: ((usage: { inputTokens: number }) => void) | undefined;
    const stream = vi.fn<NonNullable<ModelProvider["stream"]>>(async (req, delta) => {
      late = req.onInterruptedUsage;
      delta({ type: "text", text: "incomplete" });
      late?.({ inputTokens: 11 });
      throw new Error("fixture connection loss");
    });
    const a = new Agent({ ...settings({ stream, generate: async () => msg("unused") }), onDelta: vi.fn(), onUsage });
    await expect(a.send("fixture")).rejects.toThrow("fixture connection loss");
    late?.({ inputTokens: 900 });
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 11 }, { ms: expect.any(Number), interrupted: true });
    expect(stream).toHaveBeenCalledOnce();
    expect(a.history.some(m => m.role === "model")).toBe(false);
  });

  it("keeps the last successfully executed step when the following model call is malformed", async () => {
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockResolvedValueOnce(commands(call("first", "fixture-read")))
      .mockResolvedValueOnce(msg("", { parts: [], finishReason: "MALFORMED_FUNCTION_CALL" }));
    const run = vi.fn(async () => "recorded fixture");
    const tool: Tool = { name: "fixture-read", description: "mock only", risk: "read", schema: z.object({}), run };
    const a = new Agent({ ...settings({ generate }), tools: new ToolRegistry([tool]) });
    await expect(a.send("work")).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL" });
    expect(run).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(a.history.at(-1)?.parts).toMatchObject([{ type: "result", id: "first", output: "recorded fixture" }]);
  });
  it("reports each completed provider reply including compaction and an empty retry", async () => {
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockResolvedValueOnce(msg("summary", { usage: { inputTokens: 1 } }))
      .mockResolvedValueOnce(msg("", { parts: [], usage: { inputTokens: 2 } }))
      .mockResolvedValueOnce(msg("answer", { usage: { inputTokens: 3 } }));
    const usage = vi.fn();
    const a = new Agent({ ...settings({ generate }), compaction: { thresholdTokens: 1, keepTurns: 1 }, onUsage: usage });
    a.history.push({ role: "user", parts: [{ type: "text", text: "earlier turn" }] }, msg("earlier output"));
    await expect(a.send("new fixture task")).resolves.toBe("answer");
    expect(generate).toHaveBeenCalledTimes(3);
    expect(usage.mock.calls.map(([u]) => u.inputTokens)).toEqual([1, 2, 3]);
    expect(usage.mock.calls.every(([, info]) => typeof info.ms === "number" && !("ttftMs" in info))).toBe(true);
  });

  it.each(["SAFETY", "UNRECOGNIZED_FINISH", "MAX_TOKENS", undefined, "STOP"])("does not infer todo completion from any provider finish (%s)", async (finishReason) => {
    const a = new Agent(settings({ generate: async () => msg("fixture output", { finishReason }) }));
    a.todos = [{ content: "unfinished fixture", status: "in_progress" }];
    const outcome = a.send("task");
    if (finishReason === "SAFETY") await expect(outcome).rejects.toMatchObject({ code: "MODEL_FINISH_REJECTED" });
    else await outcome;
    expect(a.todos[0].status).toBe("in_progress");
  });

  it.each(["SAFETY", "BLOCKED", "MAX_TOKENS", "UNEXPECTED_TOOL_CALL", "UNRECOGNIZED_FINISH"])("does not dispatch or replay a tool from an explicit non-success finish (%s)", async finishReason => {
    const run = vi.fn(async () => "should not run");
    const tool: Tool = { name: "fixture-read", description: "mock only", risk: "read", schema: z.object({}), run };
    const stream = vi.fn<NonNullable<ModelProvider["stream"]>>(async (_r, onDelta) => {
      onDelta({ type: "text", text: "Abandoned fragment" });
      return msg("", { parts: [call("proposed", tool.name)], finishReason, usage: { inputTokens: 8 } });
    });
    const onUsage = vi.fn(), onDelta = vi.fn();
    const a = new Agent({ ...settings({ generate: async () => msg("unused"), stream }), tools: new ToolRegistry([tool]), onDelta, onUsage });
    await expect(a.send("fixture")).rejects.toMatchObject({ code: "MODEL_FINISH_REJECTED" });
    expect(stream).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(onDelta.mock.calls.at(-1)).toEqual([{ type: "reset" }]);
    expect(onUsage.mock.calls.map(([u]) => u)).toEqual([{ inputTokens: 8 }]);
    expect(a.history.flatMap(m => m.parts).some(p => p.type === "call")).toBe(false);
  });

  it("shows a text-only MAX_TOKENS truncation for streamed replies", async () => {
    const onDelta = vi.fn();
    const a = new Agent({ ...settings({
      generate: async () => msg("unused"),
      stream: async (_r, delta) => { delta({ type: "text", text: "Fixture partial" }); return msg("Fixture partial", { finishReason: "MAX_TOKENS" }); },
    }), onDelta });
    await expect(a.send("fixture")).resolves.toContain("Reply truncated");
    expect(onDelta.mock.calls).toEqual([[{ type: "text", text: "Fixture partial" }], [{ type: "text", text: expect.stringContaining("Reply truncated") }]]);
  });

  it("clears abandoned streamed thought when the pool resets", async () => {
    const onThought = vi.fn();
    const onDelta = vi.fn();
    const a = new Agent({ ...settings({
      generate: async () => msg("unused"),
      stream: async (_req, delta) => {
        delta({ type: "thought", text: "abandoned" });
        delta({ type: "reset" });
        delta({ type: "text", text: "answer" });
        return msg("answer");
      },
    }), onDelta, onThought });
    expect(await a.send("work")).toBe("answer");
    expect(onThought.mock.calls).toEqual([["abandoned", false], ["", false]]);
    expect(onDelta.mock.calls).toEqual([[{ type: "reset" }], [{ type: "text", text: "answer" }]]);
  });

  it("does not postpone the reminder when attempted todo edits are invalid", async () => {
    const resultTexts: string[] = [], systems: string[] = [];
    let n = 0;
    const generate: ModelProvider["generate"] = async r => {
      systems.push(r.system);
      for (const p of r.messages.at(-1)?.parts ?? []) if (p.type === "result") resultTexts.push(p.output);
      return ++n <= 3 ? commands(call("bad" + n, "todo_write", { todos: "invalid" })) : msg("finished");
    };
    const a = new Agent(settings({ generate }));
    a.todos = [{ content: "existing task", status: "in_progress" }];
    await a.send("work");
    expect(resultTexts).toHaveLength(3);
    expect(resultTexts.every(result => !result.includes("Reminder"))).toBe(true);
    expect(systems.slice(0, 3).every(system => !system.includes("Reminder"))).toBe(true);
    expect(systems[3]).toContain("Reminder: update the todo list");
    expect(systems[3]).not.toContain("existing task");
  });

  it("keeps an already-completed parallel result after an earlier cancelled call", async () => {
    const ctl = new AbortController();
    const why = new Error("fixture abort");
    const tool: Tool = { name: "fixture-read", description: "mock only", risk: "read", schema: z.object({ order: z.number() }), run: async () => "unused" };
    const a = new Agent({
      ...settings({ generate: async () => commands(call("earlier", tool.name, { order: 1 }), call("later", tool.name, { order: 2 })) }),
      ctx: { cwd: ".", signal: ctl.signal },
      tools: new ToolRegistry([tool]),
      executeTool: async (c, ctx) => c.id === "earlier"
        ? new Promise((_resolve, reject) => ctx.signal!.addEventListener("abort", () => reject(ctx.signal!.reason), { once: true }))
        : ({ status: "success", output: "completed evidence" }),
      onToolEnd: (_tool, _args, _info, id) => { if (id === "later") setImmediate(() => ctl.abort(why)); },
    });
    await expect(a.send("work")).rejects.toBe(why);
    expect(a.history.at(-1)?.parts).toEqual([
      { type: "result", id: "earlier", name: tool.name, isError: true, output: expect.stringContaining("Interrupted") },
      { type: "result", id: "later", name: tool.name, output: "completed evidence" },
    ]);
  });
});
