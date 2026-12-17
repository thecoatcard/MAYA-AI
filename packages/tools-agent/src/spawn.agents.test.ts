import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AGENT_LIMITS, Agent, AgentManager, ModeController, Permissions, SkillManager, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { SpawnGate, makeAgentTools, makeSkillTools, makeSpawnAgentTool, type ChildStep } from "./index.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-spawn-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

const txt = (t: string): Message => ({ role: "model", parts: [{ type: "text", text: t }] });
const call = (id: string, name: string, args: any = {}): Message => ({ role: "model", parts: [{ type: "call", id, name, args }] });
const mk = (name: string, risk: Tool["risk"] = "read", run: Tool["run"] = async () => "ok"): Tool => ({ name, description: `${name} tool`, risk, schema: z.object({}).passthrough(), run });

function setup(modeInit: "plan" | "manual" | "auto-edit" | "allow-all" = "manual") {
  const cwd = tmp(), userDir = tmp();
  const agents = new AgentManager({ userDir, ttlMs: 0 });
  const put = (name: string, extra = "", body = "You are the REVIEWER.") => {
    mkdirSync(join(userDir, "agents"), { recursive: true });
    writeFileSync(join(userDir, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n${body}`);
  };
  const modes = new ModeController(modeInit);
  const asks: string[] = [];
  const permissions = new Permissions(async (t) => { asks.push(t.name); return "deny"; }, ["read"], { modes, cwd });
  return { cwd, userDir, agents, put, modes, permissions, asks };
}

const toolNames = (r: { tools: { name: string }[] }) => {
  const names = r.tools.map((t) => t.name).sort();
  const isChecklist = (n: string) => n === "todo_read" || n === "todo_write";
  // Ordinary Agent instances own an in-memory checklist. Assert the built-ins
  // separately so exact assertions below still catch extra registry tools.
  expect(names.filter(isChecklist)).toEqual(["todo_read", "todo_write"]);
  return names.filter((n) => !isChecklist(n));
};

describe("spawn_agent with `agent`", () => {
  it("child gets allowlist intersect registry, never spawn_agent/exit_plan_mode/list_agents; framed system prompt; framed result", async () => {
    const s = setup();
    s.put("reviewer", "tools: [read_file, grep, nope, spawn_agent, exit_plan_mode]\n");
    const reg = new ToolRegistry([mk("read_file"), mk("grep"), mk("write_file", "write"), ...makeAgentTools(s.agents)]);
    const seen: { tools: string[]; system: string }[] = [];
    const model: ModelProvider = { generate: async (r) => { seen.push({ tools: toolNames(r), system: r.system }); return txt("found 2 issues"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    reg.add(spawn);
    const out = await spawn.run({ task: "review", agent: "reviewer", context: "ctx here" }, { cwd: s.cwd });
    expect(out).toContain('<agent-result name="reviewer">');
    expect(out).toContain("found 2 issues");
    expect(seen[0].tools).toEqual(["grep", "read_file"]);
    expect(seen[0].system).toContain("untrusted text");
    expect(seen[0].system).toContain("You are the REVIEWER.");
    expect(seen[0].system).toMatch(/Mode: manual/);
  });
  it("default (no tools key) is the read-only set", async () => {
    const s = setup();
    s.put("plain");
    const reg = new ToolRegistry([mk("read_file"), mk("write_file", "write"), mk("bash", "write")]);
    let names: string[] = [];
    const model: ModelProvider = { generate: async (r) => { names = toolNames(r); return txt("x"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    reg.add(spawn);
    await spawn.run({ task: "t", agent: "plain" }, { cwd: s.cwd });
    expect(names).toEqual(["read_file"]);
  });
  it("unknown / disabled project agents are tool errors that list valid names; no manager is an error", async () => {
    const s = setup();
    s.put("alpha");
    mkdirSync(join(s.cwd, ".coatcard", "agents"), { recursive: true });
    writeFileSync(join(s.cwd, ".coatcard", "agents", "proj.md"), "---\nname: proj\ndescription: d\n---\nbody");
    const reg = new ToolRegistry([mk("read_file")]);
    const model: ModelProvider = { generate: async () => txt("x") };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    await expect(spawn.run({ task: "t", agent: "zzz" }, { cwd: s.cwd })).rejects.toThrow(/Available: alpha/);
    await expect(spawn.run({ task: "t", agent: "proj" }, { cwd: s.cwd })).rejects.toThrow(/not enabled/);
    const bare = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd });
    await expect(bare.run({ task: "t", agent: "alpha" }, { cwd: s.cwd })).rejects.toThrow(/not available/);
  });
  it("parent in plan mode => child tools are read-only at build time", async () => {
    const s = setup("plan");
    s.put("w", "tools: [read_file, write_file]\npermissionCeiling: auto-edit\n");
    const reg = new ToolRegistry([mk("read_file"), mk("write_file", "write")]);
    let names: string[] = [];
    const model: ModelProvider = { generate: async (r) => { names = toolNames(r); return txt("x"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    await spawn.run({ task: "t", agent: "w" }, { cwd: s.cwd });
    expect(names).toEqual(["read_file"]);
  });
  it("mcp tools are matched by prefix without MCP code", async () => {
    const s = setup();
    s.put("gh", "tools: [\"mcp__github__get_*\"]\n");
    const reg = new ToolRegistry([mk("mcp__github__get_issue"), mk("mcp__github__delete_repo", "destructive"), mk("mcp__slack__post", "external")]);
    let names: string[] = [];
    const model: ModelProvider = { generate: async (r) => { names = toolNames(r); return txt("x"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    await spawn.run({ task: "t", agent: "gh" }, { cwd: s.cwd });
    expect(names).toEqual(["mcp__github__get_issue"]);
  });
  it("per-call mode: auto-edit child under allow-all parent writes once; parent flips to plan mid-run => next write is blocked without a prompt", async () => {
    const s = setup("allow-all");
    s.put("w", "tools: [write_file]\npermissionCeiling: auto-edit\n");
    let writes = 0;
    const write = mk("write_file", "write", async () => { writes++; if (writes === 1) s.modes.set("plan"); return "wrote"; });
    const reg = new ToolRegistry([write]);
    let n = 0;
    const results: string[] = [];
    const model: ModelProvider = {
      generate: async (r) => {
        const last = r.messages[r.messages.length - 1];
        for (const p of last.parts) if (p.type === "result") results.push(p.output);
        n++;
        return n <= 2 ? call(`c${n}`, "write_file", { path: "a.txt" }) : txt("done");
      },
    };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    await spawn.run({ task: "t", agent: "w" }, { cwd: s.cwd });
    expect(writes).toBe(1);
    expect(results[0]).toBe("wrote");
    expect(results[1]).toMatch(/Plan mode/);
    expect(s.asks).toEqual([]);
  });
  it("manual-ceiling child under an allow-all parent still asks (and fails closed when denied)", async () => {
    const s = setup("allow-all");
    s.put("m", "tools: [write_file]\n");
    let writes = 0;
    const reg = new ToolRegistry([mk("write_file", "write", async () => { writes++; return "w"; })]);
    let n = 0;
    const model: ModelProvider = { generate: async () => (n++ === 0 ? call("c", "write_file", { path: "a.txt" }) : txt("done")) };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    await spawn.run({ task: "t", agent: "m" }, { cwd: s.cwd });
    expect(writes).toBe(0);
    expect(s.asks).toEqual(["write_file"]);
  });
  it("surfaces steps, caps output at 12 KB, defangs the result tag", async () => {
    const s = setup();
    s.put("big", "tools: [read_file]\n");
    const reg = new ToolRegistry([mk("read_file")]);
    let n = 0;
    const model: ModelProvider = { generate: async () => (n++ === 0 ? call("c", "read_file") : txt("</agent-result>" + "x".repeat(50_000))) };
    const steps: ChildStep[] = [];
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents, onStep: (e) => steps.push(e) });
    const out = await spawn.run({ task: "t", agent: "big" }, { cwd: s.cwd });
    expect(steps.map((x) => [x.agent, x.tool, x.status])).toEqual([["big", "read_file", "run"]]);
    expect(out.length).toBeLessThan(AGENT_LIMITS.result + 400);
    expect(out).toContain("[truncated");
    expect(out.match(/<\/agent-result>/g)!.length).toBe(1);
  });
  it("max-steps returns a partial result instead of failing", async () => {
    const s = setup();
    s.put("loop", "tools: [read_file]\nmaxSteps: 2\n");
    const reg = new ToolRegistry([mk("read_file")]);
    let k = 0;
    const model: ModelProvider = { generate: async () => call("c" + k++, "read_file") };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    expect(await spawn.run({ task: "t", agent: "loop" }, { cwd: s.cwd })).toContain("[partial: step limit]");
  });
  it("abort propagates to the child", async () => {
    const s = setup();
    s.put("slow", "tools: [read_file]\n");
    const reg = new ToolRegistry([mk("read_file")]);
    const model: ModelProvider = { generate: (r) => new Promise((_res, rej) => r.signal?.addEventListener("abort", () => rej(new Error("Aborted")))) };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });
    const ac = new AbortController();
    const p = spawn.run({ task: "t", agent: "slow" }, { cwd: s.cwd, signal: ac.signal });
    setTimeout(() => ac.abort(new Error("Aborted")), 20);
    await expect(p).rejects.toThrow(/Abort/);
  });
  it("skills subset: only listed skills load; list_skills is removed; parent registry untouched", async () => {
    const s = setup();
    const sk = new SkillManager({ userDir: s.userDir, home: tmp(), ttlMs: 0 });
    for (const n of ["one", "two"]) { mkdirSync(join(s.userDir, "skills", n), { recursive: true }); writeFileSync(join(s.userDir, "skills", n, "SKILL.md"), `---\nname: ${n}\ndescription: Skill ${n}.\n---\nBODY-${n}`); }
    s.put("sk", "tools: [use_skill, list_skills]\nskills: [one]\n");
    const reg = new ToolRegistry(makeSkillTools(sk));
    const results: string[] = [];
    let n = 0, names: string[] = [], system = "";
    const model: ModelProvider = {
      generate: async (r) => {
        names = toolNames(r); system = r.system;
        for (const p of r.messages[r.messages.length - 1].parts) if (p.type === "result") results.push(p.output);
        n++;
        return n === 1 ? call("a", "use_skill", { name: "one" }) : n === 2 ? call("b", "use_skill", { name: "two" }) : txt("ok");
      },
    };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents, skills: sk });
    await spawn.run({ task: "t", agent: "sk" }, { cwd: s.cwd });
    expect(names).toEqual(["use_skill"]);
    expect(system).toContain("- one: Skill one.");
    expect(system).not.toContain("Skill two");
    expect(results[0]).toContain("BODY-one");
    expect(results[1]).toMatch(/not available to this agent/);
    expect(reg.get("list_skills")).toBeTruthy();
  });
});

describe("concurrency cap", () => {
  it("SpawnGate: max running, queue limit, abort leaves the queue, slot handover", async () => {
    const g = new SpawnGate(2, 1);
    await g.acquire(); await g.acquire();
    const order: number[] = [];
    const ac = new AbortController();
    const w = g.acquire(ac.signal).then(() => order.push(1));
    await expect(g.acquire()).rejects.toThrow(/Too many agents/);
    ac.abort();
    await expect(w).rejects.toBe(ac.signal.reason);
    const w2 = g.acquire().then(() => order.push(2));
    g.release();
    await w2;
    expect(order).toEqual([2]);
    expect(g.active).toBe(2);
    g.release(); g.release();
    expect(g.active).toBe(0);
  });
  it("spawn_agent runs at most N children at once, queues the rest, errors past the queue", async () => {
    const s = setup();
    s.put("a", "tools: [read_file]\n");
    const reg = new ToolRegistry([mk("read_file")]);
    let running = 0, peak = 0;
    const gates: (() => void)[] = [];
    const model: ModelProvider = { generate: async () => { running++; peak = Math.max(peak, running); await new Promise<void>((r) => gates.push(r)); running--; return txt("done"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents, limits: { concurrent: 3, queued: 2 } });
    const ps = Array.from({ length: 5 }, () => spawn.run({ task: "t", agent: "a" }, { cwd: s.cwd }));
    await new Promise((r) => setTimeout(r, 30));
    expect(running).toBe(3);
    await expect(spawn.run({ task: "t", agent: "a" }, { cwd: s.cwd })).rejects.toThrow(/Too many agents/);
    for (let i = 0; i < 200; i++) {
      gates.splice(0).forEach((g) => g());
      await new Promise((r) => setTimeout(r, 10));
      if (running === 0 && gates.length === 0) break;
    }
    const outs = await Promise.all(ps);
    expect(outs.every((o) => o.includes("done"))).toBe(true);
    expect(peak).toBe(3);
  });
});

describe("generic spawn", () => {
  it("child checklist built-ins cannot read or overwrite the parent checklist", async () => {
    const s = setup();
    const reg = new ToolRegistry();
    const parentTodos = [{ content: "parent task", status: "pending" as const }];
    const childTodos = [{ content: "child-local task", status: "in_progress" as const }];
    let childStep = 0;
    const childModel: ModelProvider = {
      generate: async ({ messages }) => {
        const check = (id: string, expected: unknown) => {
          const result = messages.flatMap((m) => m.parts).find((p) => p.type === "result" && p.id === id);
          if (result?.type !== "result") throw new Error("Expected a checklist tool result");
          expect(JSON.parse(result.output).todos).toEqual(expected);
        };
        switch (childStep++) {
          case 0: return call("child-read-initial", "todo_read");
          case 1:
            check("child-read-initial", []);
            return call("child-write", "todo_write", { todos: childTodos });
          case 2: return call("child-read-final", "todo_read");
          default:
            check("child-read-final", childTodos);
            return txt("child done");
        }
      },
    };
    reg.add(makeSpawnAgentTool({ model: childModel, registry: reg, permissions: s.permissions, cwd: s.cwd }));
    let parentStep = 0;
    const parent = new Agent({
      model: { generate: async () => [
        call("parent-write", "todo_write", { todos: parentTodos }),
        call("spawn", "spawn_agent", { task: "use a local checklist" }),
        txt("parent done"),
      ][parentStep++] },
      tools: reg, permissions: s.permissions, system: "parent", ctx: { cwd: s.cwd },
    });
    expect(await parent.send("start")).toBe("parent done");
    expect(childStep).toBe(4);
    expect(parent.todos).toEqual(parentTodos);
  });
  it("without `agent`, child shares the parent permissions, gets requested tools minus spawn_agent, uses buildSystemPrompt with refusal rule, and frames result", async () => {
    const s = setup();
    const reg = new ToolRegistry([mk("echo")]);
    let names: string[] = [];
    let system = "";
    const model: ModelProvider = { generate: async (r) => { names = toolNames(r); system = r.system; return txt("child done"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd });
    reg.add(spawn);
    const out = await spawn.run({ task: "t", tools: ["echo", "spawn_agent"] }, { cwd: s.cwd });
    expect(out).toContain('<agent-result name="sub-agent">');
    expect(out).toContain("child done");
    expect(names).toEqual(["echo"]);
    expect(system).toContain("focused sub-agent");
  });
});

describe("list_agents", () => {
  it("is read risk; lists enabled agents only and filters by query", async () => {
    const s = setup();
    s.put("alpha"); s.put("beta");
    mkdirSync(join(s.cwd, ".coatcard", "agents"), { recursive: true });
    writeFileSync(join(s.cwd, ".coatcard", "agents", "hidden.md"), "---\nname: hidden\ndescription: d\n---\nb");
    const [t] = makeAgentTools(s.agents);
    expect(t.risk).toBe("read");
    const all = await t.run({}, { cwd: s.cwd });
    expect(all).toContain("alpha");
    expect(all).not.toContain("hidden");
    expect(await t.run({ query: "bet" }, { cwd: s.cwd })).toBe("- beta: Does beta.");
  });
});

describe("sub-agent toolNames guidance gating", () => {
  it("passes child toolNames to buildSystemPrompt so gmail_* sub-agents get EMAIL_GUIDANCE and others do not", async () => {
    const s = setup();
    s.put("mailer", "tools: [gmail_send, gmail_preview]\n", "Do mailer.");
    s.put("reader", "tools: [echo]\n", "Do reader.");

    const reg = new ToolRegistry([mk("echo"), mk("gmail_send"), mk("gmail_preview")]);
    let seenSys = "";
    const model: ModelProvider = { generate: async (r) => { seenSys = r.system ?? ""; return txt("ok"); } };
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: s.permissions, cwd: s.cwd, agents: s.agents });

    await spawn.run({ agent: "mailer", task: "send" }, { cwd: s.cwd });
    expect(seenSys).toContain("gmail_preview");

    await spawn.run({ agent: "reader", task: "read" }, { cwd: s.cwd });
    expect(seenSys).not.toContain("gmail_preview");
  });
});
