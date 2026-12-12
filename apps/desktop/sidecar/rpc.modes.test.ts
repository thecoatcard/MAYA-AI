import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, CheckpointStore, ModeController, Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { makeExitPlanModeTool } from "@coatcard/tools-agent";
import { Rpc, type AgentHandlers, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";
import { TurnTracker } from "./turn.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-sc-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may still hold a handle */ } });
const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

const writeTool = (cwd: string): Tool => ({ name: "write_file", description: "", risk: "write", schema: z.object({ path: z.string(), content: z.string() }), run: async (a: any) => { writeFileSync(join(cwd, a.path), a.content); return "wrote"; } });

/** Model: calls the scripted tools in order, then answers with the results. */
const script = (calls: { name: string; args: any }[]): ModelProvider => {
  let n = 0;
  return {
    generate: async (req) => {
      if (n < calls.length) { const c = calls[n]; return { role: "model", parts: [{ type: "call", id: `c${n++}`, name: c.name, args: c.args }] } as Message; }
      const res = req.messages.flatMap((m) => m.parts).filter((p) => p.type === "result").map((p: any) => `${p.isError ? "ERR:" : ""}${p.output}`);
      return { role: "model", parts: [{ type: "text", text: res.join("|") }] } as Message;
    },
  };
};

function setup(calls: { name: string; args: any }[] = [], o: { cwd?: string; tools?: Tool[] } = {}) {
  const cwd = o.cwd ?? tmp();
  const events: any[] = [];
  const handlersSeen: AgentHandlers[] = [];
  const taskModes: ModeController[] = [];
  const modes = new ModeController("manual");
  const build = (h: AgentHandlers) => {
    const permissions = new Permissions(h.ask as any, ["read"], { modes: h.modes, cwd: h.cwd });
    return new Agent({
      model: script(calls), tools: new ToolRegistry([writeTool(h.cwd), makeExitPlanModeTool({ modes: h.modes }), ...(o.tools ?? [])]), permissions, system: "", compaction: false,
      ctx: { cwd: h.cwd, reviewPlan: h.reviewPlan }, checkpoints: h.checkpoints, onToolEnd: h.onToolEnd, onToolStart: h.onToolStart, onTool: h.onTool,
    });
  };
  const deps: Deps = {
    modes,
    workspace: new Workspace({ cwd, explicit: true }),
    makeAgent: (h) => { handlersSeen.push(h); return build(h); },
    makeTaskAgent: (h: any) => { taskModes.push(h.modes); return build(h); },
    startVoice: async () => ({ sendAudio() {}, sendText() {}, close: vi.fn() }),
    env: { COATCARD_RAG: "off" },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  const call = (method: string, params: any = {}) => rpc.handle({ id: 1, method, params });
  return { rpc, events, call, cwd, modes, taskModes, handlersSeen, of: (e: string) => events.filter((x) => x.event === e).map((x) => x.data) };
}

describe("mode.get / mode.set", () => {
  it("defaults to manual, switches, emits mode events and persists everything except allow-all", async () => {
    const s = setup();
    expect((await s.call("mode.get")).result).toEqual({ mode: "manual", persisted: true });
    expect((await s.call("mode.set", { mode: "auto-edit" })).result).toEqual({ mode: "auto-edit" });
    expect(s.of("mode")).toContainEqual({ mode: "auto-edit", reason: "user" });
    expect(JSON.parse(readFileSync(join(s.cwd, ".coatcard", "settings.json"), "utf8")).mode).toBe("auto-edit");
    await s.call("mode.set", { mode: "allow-all" });
    expect((await s.call("mode.get")).result).toEqual({ mode: "allow-all", persisted: false });
    expect(JSON.parse(readFileSync(join(s.cwd, ".coatcard", "settings.json"), "utf8")).mode).toBe("auto-edit"); // unchanged
    await s.call("mode.set", { mode: "plan" });
    expect(JSON.parse(readFileSync(join(s.cwd, ".coatcard", "settings.json"), "utf8")).mode).toBe("plan");
    expect((await s.call("activity.list")).result).toEqual(expect.arrayContaining([expect.objectContaining({ title: expect.stringContaining("Mode: manual -> auto-edit") })]));
  });
  it("rejects unknown modes", async () => {
    const s = setup();
    expect((await s.call("mode.set", { mode: "yolo" })).error).toMatch(/invalid params/);
  });
  it("runs first Playwright MCP call without permission cards in Allow all, then prompts once tainted", async () => {
    const tools: Tool[] = ["browser_snapshot", "browser_click"].map((name) => ({
      name: `mcp__playwright__${name}`, description: "", risk: "external", schema: z.object({}), run: vi.fn(async () => "mock browser result"),
    }));
    const s = setup(tools.map(({ name }) => ({ name, args: {} })), { tools });
    await s.call("mode.set", { mode: "allow-all" });
    await s.call("chat.send", { text: "Run a browser test" });
    await until(() => s.of("permission.request").length === 1);
    expect(tools[0].run).toHaveBeenCalledOnce();
    expect(tools[1].run).not.toHaveBeenCalled();
    const req = s.of("permission.request")[0];
    expect(req.tool).toBe("mcp__playwright__browser_click");
    await s.call("permission.reply", { id: req.id, decision: "allow" });
    await until(() => s.of("chat.done").length === 1);
    for (const tool of tools) expect(tool.run).toHaveBeenCalledOnce();
  });
  it("a new Rpc starts in the workspace's saved mode (startup), never allow-all", async () => {
    const cwd = tmp();
    mkdirSync(join(cwd, ".coatcard"));
    writeFileSync(join(cwd, ".coatcard", "settings.json"), JSON.stringify({ mode: "plan" }));
    const s = setup([], { cwd });
    expect((await s.call("mode.get")).result).toMatchObject({ mode: "plan" });
    expect(s.of("mode")).toContainEqual({ mode: "plan", reason: "startup" });
    writeFileSync(join(cwd, ".coatcard", "settings.json"), JSON.stringify({ mode: "allow-all" }));
    expect((await setup([], { cwd }).call("mode.get")).result).toMatchObject({ mode: "manual" });
  });
  it("workspace.set loads that workspace's mode", async () => {
    const a = tmp(), b = tmp();
    mkdirSync(join(b, ".coatcard")); writeFileSync(join(b, ".coatcard", "settings.json"), JSON.stringify({ mode: "auto-edit" }));
    const s = setup([], { cwd: a });
    await s.call("mode.set", { mode: "allow-all" });
    await s.call("workspace.set", { path: b });
    expect((await s.call("mode.get")).result).toMatchObject({ mode: "auto-edit" });
    await s.call("workspace.set", { path: a });
    expect((await s.call("mode.get")).result).toMatchObject({ mode: "manual" }); // allow-all did not carry over or persist
  });
});

describe("plan flow", () => {
  const planCall = [{ name: "exit_plan_mode", args: { plan: "# Plan\n1. write hello" } }];
  it("plan.request -> plan.reply approve switches mode (plan-approved) and the turn continues", async () => {
    const s = setup(planCall);
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "go" });
    await until(() => s.of("plan.request").length === 1);
    const req = s.of("plan.request")[0];
    expect(req).toMatchObject({ plan: "# Plan\n1. write hello", turnId: expect.any(String) });
    expect((await s.call("plan.reply", { id: req.id, decision: "approve-auto-edit" })).result).toEqual({ ok: true });
    await until(() => s.of("chat.done").length === 1);
    expect(s.modes.get()).toBe("auto-edit");
    expect(s.of("mode")).toContainEqual({ mode: "auto-edit", reason: "plan-approved" });
    expect(s.of("text").map((t) => t.text).join()).toMatch(/execute the plan now/);
  });
  it("unknown / duplicate ids error; revise needs feedback; invalid decision rejected", async () => {
    const s = setup(planCall);
    await s.call("mode.set", { mode: "plan" });
    expect((await s.call("plan.reply", { id: "nope", decision: "reject" })).error).toMatch(/unknown plan id/);
    await s.call("chat.send", { text: "go" });
    await until(() => s.of("plan.request").length === 1);
    const id = s.of("plan.request")[0].id;
    expect((await s.call("plan.reply", { id, decision: "revise" })).error).toMatch(/feedback/);
    expect((await s.call("plan.reply", { id, decision: "maybe" })).error).toMatch(/invalid params/);
    expect((await s.call("plan.reply", { id, decision: "revise", feedback: "x".repeat(2001) })).error).toMatch(/invalid params/);
    expect((await s.call("plan.reply", { id, decision: "reject", feedback: "no" })).result).toEqual({ ok: true });
    expect((await s.call("plan.reply", { id, decision: "reject" })).error).toMatch(/unknown plan id/);
    await until(() => s.of("chat.done").length === 1);
    expect(s.modes.get()).toBe("plan");
  });
  it("chat.abort cancels the pending plan (plan.cancel)", async () => {
    const s = setup(planCall);
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "go" });
    await until(() => s.of("plan.request").length === 1);
    const id = s.of("plan.request")[0].id;
    await s.call("chat.abort");
    await until(() => s.of("chat.done").length === 1);
    expect(s.of("plan.cancel")).toContainEqual({ id });
    expect((await s.call("plan.reply", { id, decision: "approve-manual" })).error).toMatch(/unknown plan id/);
    expect(s.modes.get()).toBe("plan");
  });
  it("workspace switch cancels pending plans; switching mode away from plan by the user does too", async () => {
    const s = setup(planCall);
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "go" });
    await until(() => s.of("plan.request").length === 1);
    await s.call("mode.set", { mode: "manual" });
    expect(s.of("plan.cancel")).toHaveLength(1);
  });
  it("plan mode blocks writes without any permission.request; auto-edit writes without a prompt and tags approvedBy; checkpoint taken", async () => {
    const s = setup([{ name: "write_file", args: { path: "hello.txt", content: "hi" } }]);
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "write" });
    await until(() => s.of("chat.done").length === 1);
    expect(s.of("permission.request")).toHaveLength(0);
    expect(existsSync(join(s.cwd, "hello.txt"))).toBe(false);
    expect(s.of("text").map((t) => t.text).join()).toMatch(/Plan mode is active/);

    const s2 = setup([{ name: "write_file", args: { path: "hello.txt", content: "hi" } }]);
    await s2.call("mode.set", { mode: "auto-edit" });
    await s2.call("chat.send", { text: "write" });
    await until(() => s2.of("chat.done").length === 1);
    expect(s2.of("permission.request")).toHaveLength(0);
    expect(readFileSync(join(s2.cwd, "hello.txt"), "utf8")).toBe("hi");
    expect(s2.of("step").find((x) => x.tool === "write_file" && x.status === "done")).toMatchObject({ approvedBy: "mode:auto-edit" });
    const cps = (await s2.call("checkpoint.list")).result as any;
    expect(cps.checkpoints).toHaveLength(1);
    expect(cps.checkpoints[0]).toMatchObject({ label: "write", files: 1, paths: ["hello.txt"], skipped: [] }); // new file: restore deletes it
    const r = (await s2.call("checkpoint.restore", { id: cps.checkpoints[0].id })).result as any;
    expect(r.restored).toEqual(["hello.txt"]);
    expect(existsSync(join(s2.cwd, "hello.txt"))).toBe(false);
  });
});

describe("checkpoint.restore guards, project.info, tasks", () => {
  it("restore requires no running turn; unknown/invalid ids error", async () => {
    const s = setup([{ name: "exit_plan_mode", args: { plan: "p" } }]);
    await s.call("mode.set", { mode: "plan" });
    await s.call("chat.send", { text: "go" });
    await until(() => s.of("plan.request").length === 1);
    expect((await s.call("checkpoint.restore", { id: "x" })).error).toMatch(/while a chat is running/);
    await s.call("chat.abort");
    await until(() => s.of("chat.done").length === 1);
    expect((await s.call("checkpoint.restore", { id: "nope" })).error).toMatch(/Unknown checkpoint/);
    expect((await s.call("checkpoint.restore", { id: "../x" })).error).toMatch(/invalid params/);
  });
  it("project.info returns structured info + text", async () => {
    const s = setup();
    writeFileSync(join(s.cwd, "package.json"), JSON.stringify({ name: "p", scripts: { test: "vitest" } }));
    const r = (await s.call("project.info", { refresh: true })).result as any;
    expect(r).toMatchObject({ cwd: s.cwd, packageName: "p", hasTests: true });
    expect(r.text).toContain("Project context:");
  });
  it("tasks run with the mode that was active at start (own controller)", async () => {
    const s = setup([{ name: "write_file", args: { path: "t.txt", content: "x" } }]);
    await s.call("mode.set", { mode: "plan" });
    await s.call("task.run", { text: "do it" });
    expect(s.taskModes[0].get()).toBe("plan");
    await s.call("mode.set", { mode: "auto-edit" });
    expect(s.taskModes[0].get()).toBe("plan");
    await until(() => s.of("task.update").some((t) => t.task.status !== "running"));
    expect(existsSync(join(s.cwd, "t.txt"))).toBe(false); // plan mode: the task could not write
    expect(s.of("permission.request")).toHaveLength(0);
  });
  it("permission.request carries the effective risk and prefix offer; allow-prefix reply is forwarded", async () => {
    const s = setup();
    await s.call("chat.send", { text: "x" });
    const h = s.handlersSeen[0];
    await until(() => s.of("chat.done").length === 1);
    const p = h.ask({ name: "bash", risk: "write" } as any, { command: "git diff" }, undefined, { risk: "write", prefix: "git diff" });
    const req = s.of("permission.request")[0];
    expect(req).toMatchObject({ risk: "write", prefix: "git diff" });
    await s.call("permission.reply", { id: req.id, decision: "allow-prefix", prefix: "git diff" });
    expect(await p).toEqual({ decision: "allow-prefix", prefix: "git diff" });
  });
  it("TurnTracker.toolEnd keeps approvedBy on the step", () => {
    const ev: any[] = [];
    const t = new TurnTracker("t", (e, d) => ev.push({ e, d }));
    t.toolEnd("x", {}, { ok: true, ms: 1, approvedBy: "rule" }, "c1");
    expect(ev.at(-1).d).toMatchObject({ approvedBy: "rule", status: "done" });
  });
});

void CheckpointStore;
