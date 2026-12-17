import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent, ModeController, Permissions, ToolRegistry, TODO_NUDGE_MAX, type Message, type ModelProvider, type PermissionMode, type Tool, type Todo } from "./index.js";

const ping: Tool = { name: "ping", description: "", risk: "read", schema: z.object({}), run: async () => "pong" };
const bad: Tool = { name: "bad", description: "", risk: "read", schema: z.object({}), run: async () => { throw new Error("boom"); } };
const call = (id: string, name: string, args: Record<string, unknown> = {}): Message => ({ role: "model", parts: [{ type: "call", id, name, args }] });
const text = (t: string): Message => ({ role: "model", parts: [{ type: "text", text: t }] });
const todo = (id: string, ...s: Array<[string, Todo["status"]]>) => call(id, "todo_write", { todos: s.map(([content, status]) => ({ content, status })) });

function run(script: Message[], mode: PermissionMode = "manual") {
  const seen: Message[][] = [];
  const systems: string[] = [];
  let n = 0;
  const model: ModelProvider = { async generate(req) { seen.push(structuredClone(req.messages)); systems.push(req.system); return script[n++]; } };
  const emitted: Todo[][] = [];
  const modes = new ModeController(mode);
  const a = new Agent({ model, tools: new ToolRegistry([ping, bad]), permissions: new Permissions(async () => "allow", ["read"], { modes, cwd: "." }), system: "", ctx: { cwd: "." }, compaction: false, onTodos: (t) => emitted.push(structuredClone(t)) });
  const reminders = () => systems.filter((system) => system.includes("Reminder: update the todo list")).length;
  return { a, emitted, reminders, seen, systems };
}
const pings = (k: number, from = 0) => Array.from({ length: k }, (_, i) => call(`p${from + i}`, "ping"));

describe("todo progress nudge", () => {
  it("injects a reminder once per 3 tool rounds without todo_write", async () => {
    const { a, reminders } = run([todo("t", ["a", "in_progress"], ["b", "pending"]), ...pings(6), text("done")]);
    await a.send("go");
    expect(reminders()).toBe(2); // after rounds 3 and 6 following the last todo_write
  });
  it("is capped and does not repeat forever", async () => {
    const { a, reminders } = run([todo("t", ["a", "in_progress"], ["b", "pending"]), ...pings(20), text("done")]);
    await a.send("go");
    expect(reminders()).toBe(TODO_NUDGE_MAX);
  });
  it("todo_write resets the counter and each call emits onTodos", async () => {
    const { a, emitted, reminders } = run([
      todo("t1", ["a", "in_progress"], ["b", "pending"]), ...pings(2),
      todo("t2", ["a", "completed"], ["b", "in_progress"]), ...pings(2),
      todo("t3", ["a", "completed"], ["b", "completed"]), text("done"),
    ]);
    await a.send("go");
    expect(reminders()).toBe(0);
    expect(emitted.length).toBe(3);
    expect(emitted[1].map((t) => t.status)).toEqual(["completed", "in_progress"]);
  });
  it("never nudges in plan mode, or when there is no open item", async () => {
    const p = run([todo("t", ["a", "in_progress"]), ...pings(6), text("done")], "plan");
    await p.a.send("go");
    expect(p.reminders()).toBe(0);
    const q = run([todo("t", ["a", "completed"]), ...pings(6), text("done")]);
    await q.a.send("go");
    expect(q.reminders()).toBe(0);
  });
  it("keeps the todos across turns (not reset by a new send)", async () => {
    const { a } = run([todo("t", ["a", "pending"]), text("one"), text("two")]);
    await a.send("1");
    await a.send("2");
    expect(a.todos).toEqual([{ content: "a", status: "pending" }]);
  });
  it("lets the model read scoped, redacted status without promoting item content into system guidance", async () => {
    const { a, seen, systems } = run([call("r1", "todo_read"), text("x")]);
    a.todos = [{ content: "Verify local output Bearer ThisIsOnlyAFixture123456", status: "in_progress" }];
    await a.send("go");
    const result = seen.at(-1)?.flatMap((m) => m.parts).find((part) => part.type === "result");
    expect(result).toMatchObject({ output: expect.stringContaining("Verify local output Bearer [REDACTED]") });
    expect(systems.join("")).not.toContain("Verify local output");
  });

  it("rejects multiple simultaneous active items without publishing the invalid list", async () => {
    const { a, seen } = run([todo("t", ["x", "in_progress"], ["y", "in_progress"]), text("x")]);
    await a.send("go");
    expect(a.todos).toEqual([]);
    expect(seen.at(-1)?.flatMap((m) => m.parts).find((part) => part.type === "result")).toMatchObject({ isError: true });
  });
});

describe("clean turn end", () => {
  it("does not infer completion from a model reply", async () => {
    const { a, emitted } = run([todo("t", ["a", "in_progress"], ["b", "pending"]), text("all done")]);
    await a.send("go");
    expect(a.todos.map((t) => t.status)).toEqual(["in_progress", "pending"]);
    expect(emitted.at(-1)!.map((t) => t.status)).toEqual(["in_progress", "pending"]);
  });
  it("leaves the list alone when a tool call failed", async () => {
    const { a } = run([todo("t", ["a", "in_progress"]), call("b1", "bad"), text("could not")]);
    await a.send("go");
    expect(a.todos[0].status).toBe("in_progress");
  });
  it("leaves the list alone on abort/error and in plan mode", async () => {
    const r = run([todo("t", ["a", "in_progress"])]); // model runs out of script -> throws
    await expect(r.a.send("go")).rejects.toBeTruthy();
    expect(r.a.todos[0].status).toBe("in_progress");
    const p = run([todo("t", ["a", "in_progress"]), text("plan text")], "plan");
    await p.a.send("go");
    expect(p.a.todos[0].status).toBe("in_progress");
  });
});
