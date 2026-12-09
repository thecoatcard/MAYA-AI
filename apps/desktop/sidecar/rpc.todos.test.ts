import { describe, it, expect } from "vitest";
import { Agent, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { z } from "zod";
import { Rpc, type Deps } from "./rpc.js";

const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const ping: Tool = { name: "ping", description: "", risk: "read", schema: z.object({}), run: async () => "pong" };
const wr = (id: string, ...s: Array<[string, string]>): Message => ({ role: "model", parts: [{ type: "call", id, name: "todo_write", args: { todos: s.map(([content, status]) => ({ content, status })) } }] });

function model(): ModelProvider {
  const script: Message[] = [
    wr("t1", ["a", "in_progress"], ["b", "pending"]),
    { role: "model", parts: [{ type: "call", id: "p1", name: "ping", args: {} }] },
    wr("t2", ["a", "completed"], ["b", "in_progress"]),
    { role: "model", parts: [{ type: "text", text: "finished" }] },
  ];
  let n = 0;
  return { generate: async () => script[n++] };
}

describe("todos flow through the sidecar (real Agent)", () => {
  const events: any[] = [];
  const deps: Deps = {
    makeAgent: (h) => new Agent({ model: model(), tools: new ToolRegistry([ping]), permissions: new Permissions(h.ask as any), system: "", ctx: { cwd: "." }, compaction: false, onText: h.onText, onTool: h.onTool, onToolStart: h.onToolStart, onToolEnd: h.onToolEnd, onTodos: h.onTodos }),
    startVoice: async () => { throw new Error("no"); },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));

  it("chat: every todo_write and the clean-end completion arrive as `todos` events", async () => {
    await rpc.handle({ id: 1, method: "chat.send", params: { text: "go" } });
    await until(() => events.some((e) => e.event === "chat.done"));
    const t = events.filter((e) => e.event === "todos").map((e) => e.data.todos.map((x: any) => x.status).join(","));
    expect(t).toEqual(["in_progress,pending", "completed,in_progress", "completed,completed"]);
  });

  it("tasks: todo updates land on task.update", async () => {
    events.length = 0;
    await rpc.handle({ id: 2, method: "task.run", params: { text: "bg" } });
    await until(() => events.some((e) => e.event === "task.update" && e.data.task.todos?.some((x: any) => x.status === "completed")));
    expect(events.filter((e) => e.event === "todos").length).toBe(0); // task todos never hit the chat panel
    const last = events.filter((e) => e.event === "task.update").map((e) => e.data.task).filter((t: any) => t.todos?.length).at(-1);
    expect(last.todos.map((x: any) => x.status).join(",")).toMatch(/completed/);
  });
});
