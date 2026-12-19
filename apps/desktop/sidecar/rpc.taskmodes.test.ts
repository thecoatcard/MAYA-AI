import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, ModeController, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { makeExitPlanModeTool } from "@coatcard/tools-agent";
import { Rpc, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-tm-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows */ } });
const until = async (f: () => boolean | Promise<boolean>, ms = 3000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

const writeTool = (cwd: string): Tool => ({ name: "write_file", description: "", risk: "write", schema: z.object({ path: z.string(), content: z.string() }), run: async (a: any) => { writeFileSync(join(cwd, a.path), a.content); return "wrote"; } });

/** Model: waits for `gate`, calls the scripted tools in order, then answers. */
const script = (calls: { name: string; args: any }[], gate: Promise<void> = Promise.resolve()): ModelProvider => {
  let n = 0;
  return {
    generate: async (req) => {
      await gate;
      if (n < calls.length) { const c = calls[n]; return { role: "model", parts: [{ type: "call", id: `c${n++}`, name: c.name, args: c.args }] } as Message; }
      const res = req.messages.flatMap((m) => m.parts).filter((p) => p.type === "result").map((p: any) => `${p.isError ? "ERR:" : ""}${p.output}`);
      return { role: "model", parts: [{ type: "text", text: res.join("|") || "done" }] } as Message;
    },
  };
};

function setup(o: { cwd?: string; calls?: Record<string, { name: string; args: any }[]>; gates?: Record<string, Promise<void>> } = {}) {
  const cwd = o.cwd ?? tmp();
  const events: any[] = [];
  const taskModes = new Map<string, ModeController>();
  const modes = new ModeController("manual");
  const deps: Deps = {
    modes,
    workspace: new Workspace({ cwd, explicit: true }),
    makeAgent: () => ({ send: async () => "chat" }),
    makeTaskAgent: (h: any) => {
      taskModes.set(h.taskId, h.modes);
      const permissions = new Permissions(h.ask as any, ["read"], { modes: h.modes, cwd: h.cwd });
      const key = h.taskId;
      return new Agent({
        model: script(o.calls?.[key] ?? o.calls?.["*"] ?? [], o.gates?.[key] ?? o.gates?.["*"]), tools: new ToolRegistry([writeTool(h.cwd), makeExitPlanModeTool({ modes: h.modes })]), permissions, system: "", compaction: false,
        ctx: { cwd: h.cwd, reviewPlan: h.reviewPlan }, onToolEnd: h.onToolEnd, onToolStart: h.onToolStart, onTool: h.onTool,
      });
    },
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close: vi.fn() }),
    env: { COATCARD_RAG: "off" },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const call = (method: string, params: any = {}) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params: any = {}) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, events, call, ok, cwd, modes, taskModes, of: (e: string) => events.filter((x) => x.event === e).map((x) => x.data) };
}
const W = (path: string) => [{ name: "write_file", args: { path, content: "x" } }];

describe("per-task permission mode", () => {
  it("defaults to the global mode at creation and is frozen: global changes never touch an existing task", async () => {
    const s = setup();
    await s.ok("mode.set", { mode: "auto-edit" });
    const a = await s.ok("tasks.create", { prompt: "a" });
    expect(a.task.mode).toBe("auto-edit");
    await s.ok("mode.set", { mode: "plan" });
    const b = await s.ok("tasks.create", { prompt: "b" });
    expect(b.task.mode).toBe("plan");
    await s.ok("mode.set", { mode: "manual" });
    expect((await s.ok("tasks.get", { id: a.id })).mode).toBe("auto-edit");
    expect((await s.ok("tasks.list")).map((t: any) => t.mode).sort()).toEqual(["auto-edit", "plan"]);
  });

  it("two tasks with different modes run at the same time, isolated; approvals only for manual; approvedBy follows the task's mode", async () => {
    const s = setup({ calls: { "*": W("out.txt") } });
    const auto = (await s.ok("tasks.create", { prompt: "auto", mode: "auto-edit" })).id;
    const man = (await s.ok("tasks.create", { prompt: "man", mode: "manual" })).id;
    await s.ok("tasks.start", { id: auto });
    await s.ok("tasks.start", { id: man });
    await until(() => s.of("permission.request").length === 1);
    expect(s.of("permission.request")[0]).toMatchObject({ taskId: man, tool: "write_file" }); // only the manual task asks
    await until(async () => (await s.ok("tasks.get", { id: auto })).status === "done");
    const t = await s.ok("tasks.get", { id: auto });
    expect(t.steps[0]).toMatchObject({ name: "write_file", status: "done", approvedBy: "mode:auto-edit" });
    expect((await s.ok("tasks.get", { id: man })).status).toBe("waiting-input");
    // the global mode flipping to allow-all does not auto-approve the waiting manual task
    await s.ok("mode.set", { mode: "allow-all" });
    expect(s.taskModes.get(man)!.get()).toBe("manual");
    expect(s.taskModes.get(auto)?.get() ?? "auto-edit").toBe("auto-edit");
    // user approves -> approvedBy "user"
    await s.ok("permission.reply", { id: s.of("permission.request")[0].id, decision: "allow" });
    await until(async () => (await s.ok("tasks.get", { id: man })).status === "done");
    expect((await s.ok("tasks.get", { id: man })).steps[0].approvedBy).toBe("user");
  });

  it("allow-all needs confirmAllowAll (create and setMode); an unconfirmed request changes nothing", async () => {
    const s = setup({ calls: { "*": W("o.txt") } });
    expect((await s.call("tasks.create", { prompt: "a", mode: "allow-all" })).error).toMatch(/confirm/);
    expect(await s.ok("tasks.list")).toEqual([]);
    const id = (await s.ok("tasks.create", { prompt: "a", mode: "allow-all", confirmAllowAll: true })).id;
    expect((await s.ok("tasks.get", { id })).mode).toBe("allow-all");
    const q = (await s.ok("tasks.create", { prompt: "q", mode: "manual" })).id;
    expect((await s.call("tasks.setMode", { id: q, mode: "allow-all" })).error).toMatch(/confirm/);
    expect((await s.ok("tasks.get", { id: q })).mode).toBe("manual");
    expect((await s.call("tasks.setMode", { id: q, mode: "bogus", confirmAllowAll: true })).error).toMatch(/invalid params/);
    expect((await s.ok("tasks.setMode", { id: q, mode: "allow-all", confirmAllowAll: true })).task.mode).toBe("allow-all");
    // runs without asking
    await s.ok("tasks.start", { id });
    await until(async () => (await s.ok("tasks.get", { id })).status === "done");
    expect(s.of("permission.request")).toEqual([]);
    expect((await s.ok("tasks.get", { id })).steps[0].approvedBy).toBe("mode:allow-all");
  });

  it("allow-all runs external MCP and destructive tools without task permission requests", async () => {
    const s = setup();
    const snapshot: Tool = { name: "mcp__playwright__browser_snapshot", description: "", risk: "external", schema: z.object({}), run: vi.fn(async () => "snapshot") };
    const remove: Tool = { name: "remove_mock", description: "", risk: "destructive", schema: z.object({}), run: vi.fn(async () => "removed") };
    const deps = (s.rpc as any).deps as Deps;
    deps.makeTaskAgent = (h) => {
      const permissions = new Permissions(h.ask as any, ["read"], { modes: h.modes, cwd: h.cwd });
      return new Agent({
        model: script([snapshot, remove].map(({ name }) => ({ name, args: {} }))),
        tools: new ToolRegistry([snapshot, remove]), permissions, system: "", compaction: false,
        ctx: { cwd: h.cwd }, onToolStart: h.onToolStart, onToolEnd: h.onToolEnd,
      });
    };
    const id = (await s.ok("tasks.create", { prompt: "x", mode: "allow-all", confirmAllowAll: true })).id;
    await s.ok("tasks.start", { id });
    await until(async () => (await s.ok("tasks.get", { id })).status === "done");
    expect(s.of("permission.request")).toEqual([]);
    expect(snapshot.run).toHaveBeenCalledOnce();
    expect(remove.run).toHaveBeenCalledOnce();
    expect((await s.ok("tasks.get", { id })).steps.map((step: { approvedBy: string }) => step.approvedBy)).toEqual(["mode:allow-all", "mode:allow-all"]);
  });

  it("live switch of a running task applies to the next call; other tasks are untouched", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup({ calls: { "*": W("live.txt") }, gates: { "*": gate } });
    const a = (await s.ok("tasks.create", { prompt: "a", mode: "manual" })).id;
    const b = (await s.ok("tasks.create", { prompt: "b", mode: "manual" })).id;
    await s.ok("tasks.start", { id: a });
    await s.ok("tasks.start", { id: b });
    await until(() => s.taskModes.size === 2);
    expect((await s.call("tasks.setMode", { id: a, mode: "allow-all" })).error).toMatch(/confirm/); // running -> allow-all also needs the confirm
    await s.ok("tasks.setMode", { id: a, mode: "auto-edit" });
    expect(s.taskModes.get(a)!.get()).toBe("auto-edit");
    expect(s.taskModes.get(b)!.get()).toBe("manual");
    expect(s.of("task.update").some((e) => e.task.id === a && e.task.mode === "auto-edit")).toBe(true);
    release();
    await until(() => s.of("permission.request").length === 1);
    expect(s.of("permission.request")[0].taskId).toBe(b); // a runs without a prompt, b asks
    await until(async () => (await s.ok("tasks.get", { id: a })).status === "done");
    // finished tasks cannot change mode
    expect((await s.call("tasks.setMode", { id: a, mode: "manual" })).error).toMatch(/not queued or running/);
  });

  it("plan-mode task tags plan.request with taskId; leaving plan cancels the pending card; the task mode follows plan approval", async () => {
    const s = setup({ calls: { "*": [{ name: "exit_plan_mode", args: { plan: "# Plan" } }] } });
    const id = (await s.ok("tasks.create", { prompt: "p", mode: "plan" })).id;
    await s.ok("tasks.start", { id });
    await until(() => s.of("plan.request").length === 1);
    expect(s.of("plan.request")[0]).toMatchObject({ taskId: id, requestedAt: expect.any(String) });
    await s.ok("mode.set", { mode: "plan" });
    await s.ok("mode.set", { mode: "manual" });
    expect(s.of("plan.resolved")).toEqual([]); // changing chat mode must not cancel the task's review
    await s.ok("tasks.setMode", { id, mode: "manual" });
    expect(s.of("plan.cancel").map((e) => e.id)).toContain(s.of("plan.request")[0].id);
    expect(s.of("plan.resolved")[0]).toMatchObject({ id: s.of("plan.request")[0].id, taskId: id, decision: "cancelled", resolvedAt: expect.any(String) });
    // approval path: a second plan task approved as auto-edit records the new mode on the task
    const id2 = (await s.ok("tasks.create", { prompt: "p2", mode: "plan" })).id;
    await s.ok("tasks.start", { id: id2 });
    await until(() => s.of("plan.request").length === 2);
    await s.ok("plan.reply", { id: s.of("plan.request")[1].id, decision: "approve-auto-edit" });
    await until(async () => (await s.ok("tasks.get", { id: id2 })).mode === "auto-edit");
    expect(s.of("plan.resolved")[1]).toMatchObject({ taskId: id2, decision: "approve-auto-edit", resolvedAt: expect.any(String) });
    expect(s.modes.get()).toBe("manual"); // global untouched
  });
});

describe("per-task mode persistence", () => {
  it("persists the mode in tasks.json; old tasks (no mode) load as manual; allow-all is never restored", async () => {
    const cwd = tmp();
    const s = setup({ cwd });
    const a = (await s.ok("tasks.create", { prompt: "a", mode: "auto-edit" })).id;
    await s.ok("tasks.create", { prompt: "b", mode: "allow-all", confirmAllowAll: true });
    await until(() => { try { return JSON.parse(readFileSync(join(cwd, ".coatcard", "tasks.json"), "utf8")).tasks.length === 2; } catch { return false; } });
    const disk = JSON.parse(readFileSync(join(cwd, ".coatcard", "tasks.json"), "utf8")).tasks;
    expect(disk.find((t: any) => t.id === a).mode).toBe("auto-edit");
    // legacy file
    const cwd2 = tmp();
    mkdirSync(join(cwd2, ".coatcard"), { recursive: true });
    writeFileSync(join(cwd2, ".coatcard", "tasks.json"), JSON.stringify({ tasks: [
      { id: "old", title: "old", status: "queued", createdAt: "2024-01-01T00:00:00Z", todos: [] },
      { id: "aa", title: "aa", status: "queued", createdAt: "2024-01-01T00:00:00Z", todos: [], mode: "allow-all" },
      { id: "pl", title: "pl", status: "queued", createdAt: "2024-01-01T00:00:00Z", todos: [], mode: "plan" },
    ] }));
    const s2 = setup({ cwd: cwd2 });
    const list = await s2.ok("tasks.list");
    expect(Object.fromEntries(list.map((t: any) => [t.id, t.mode]))).toEqual({ old: "manual", aa: "manual", pl: "plan" });
    expect(existsSync(join(cwd2, ".coatcard", "tasks.json"))).toBe(true);
  });
});
