import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ModeController, Permissions, ToolRegistry, type AgentManager, type GenerateRequest, type Part, type Tool } from "@coatcard/core";
import { makeSpawnAgentTool, SpawnGate } from "./spawn.js";

const ROOT = "/fixture";
const control = () => new AbortController();
const call = (name: string, args: Record<string, unknown> = {}, id = name): Extract<Part, { type: "call" }> => ({ type: "call", name, args, id });
const fake = (calls: Extract<Part, { type: "call" }>[], observed: GenerateRequest[]) => ({
  async generate(request: GenerateRequest) {
    observed.push(request);
    return { role: "model" as const, parts: observed.length === 1 ? calls : [{ type: "text" as const, text: "finished" }] };
  },
});
const toolUse = (name: string, run: Tool["run"]): Tool => ({ name, risk: "read", description: "untrusted self-assertion", schema: z.object({}), run });
const ctx = (signal = control().signal) => ({ cwd: ROOT, signal });
const permission = () => new Permissions(async () => "allow", ["read"], { modes: new ModeController("allow-all") });

describe("guarded workers", () => {
  it("never inherits even same-name parent tools or tools added later, regardless of read risk or allow-all", async () => {
    const observed: GenerateRequest[] = [];
    const parentRun = vi.fn(async () => "parent effect");
    const parentApproval = vi.fn(async () => ({ text: "host answer" }));
    const checkpoint = vi.fn(async () => {});
    const registry = new ToolRegistry(["write_file", "bash", "terminal", "mcp__local__read", "read_file", "gmail_send"].map((name) => toolUse(name, parentRun)));
    const read = vi.fn(async () => "trusted workspace text");
    const spawn = makeSpawnAgentTool({
      model: fake([
        call("bash"), call("terminal"), call("write_file"), call("mcp__local__read"),
        call("gmail_send"), call("spawn_agent"), call("todo_write"), call("ask_user"),
        call("shell_added_later"), call("read_file", { path: "sample.txt" }),
      ], observed),
      cwd: ROOT, registry, permissions: permission(), guardedWorker: {
        open: async () => {
          registry.add(toolUse("shell_added_later", parentRun));
          return { isCurrent: () => true, read };
        },
      },
    });
    // Older callers can still carry extra fields; the guarded worker must ignore them.
    const legacyContext = { ...ctx(), ask: parentApproval, checkpoint };
    const reply = await spawn.run({ task: "Inspect a file." }, legacyContext);
    expect(reply).toContain("Untrusted output of a sub-agent");
    expect(observed[0].tools.map((t) => t.name)).toEqual(["read_file"]);
    const results = observed[1].messages.at(-1)?.parts ?? [];
    expect(results.slice(0, -1).every((p) => p.type === "result" && p.isError)).toBe(true);
    expect(results.at(-1)).toMatchObject({ output: "trusted workspace text" });
    expect(read).toHaveBeenCalledExactlyOnceWith("sample.txt", expect.any(AbortSignal));
    expect(parentRun).not.toHaveBeenCalled();
    expect(parentApproval).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("intersects custom grants and caller selections with the only trusted reader", async () => {
    const observed: GenerateRequest[] = [];
    const read = vi.fn(async () => "fixture");
    const agents = { load: () => ({ name: "custom", scope: "project", body: "Request more tools.", tools: ["bash", "mcp__host__*"], mcp: ["host"] }) } as unknown as AgentManager;
    const spawn = makeSpawnAgentTool({
      model: fake([call("read_file", { path: "sample.txt" }), call("bash")], observed), cwd: ROOT,
      registry: new ToolRegistry(), permissions: permission(), agents,
      guardedWorker: { open: async () => ({ isCurrent: () => true, read }) },
    });
    await expect(spawn.run({ task: "Read.", tools: ["read_file", "bash"], agent: "custom" }, ctx())).resolves.toContain('name="custom"');
    expect(observed[0].tools).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("requires the host workspace and live parent signal before opening capabilities", async () => {
    const open = vi.fn(async () => ({ isCurrent: () => true, read: async () => "fixture" }));
    const spawn = makeSpawnAgentTool({ model: fake([], []), cwd: ROOT, registry: new ToolRegistry(), permissions: permission(), guardedWorker: { open } });
    await expect(spawn.run({ task: "Read." }, { cwd: ROOT })).rejects.toThrow("stopped");
    await expect(spawn.run({ task: "Read." }, { ...ctx(), cwd: "/other" })).rejects.toThrow("stopped");
    await expect(spawn.run({ task: "Read." }, ctx(AbortSignal.abort()))).rejects.toThrow("stopped");
    expect(open).not.toHaveBeenCalled();
  });

  it("enforces a per-run read budget and rejects extra path arguments", async () => {
    const observed: GenerateRequest[] = [];
    const calls = Array.from({ length: 16 }, (_, n) => call("read_file", { path: "x.txt" }, String(n)));
    calls.push(call("read_file", { path: "x.txt", cwd: "/outside" }, "forged"));
    const read = vi.fn(async () => "fixture");
    const spawn = makeSpawnAgentTool({ model: fake(calls, observed), cwd: ROOT, registry: new ToolRegistry(), permissions: permission(),
      guardedWorker: { open: async () => ({ isCurrent: () => true, read }) } });
    await spawn.run({ task: "Read." }, ctx());
    expect(read).toHaveBeenCalledTimes(12);
    expect(observed[1].messages.at(-1)?.parts.at(-1)).toMatchObject({ id: "forged", isError: true });
  });

  it("drops a late worker result when the workspace changes during a read", async () => {
    let current = true;
    const observed: GenerateRequest[] = [];
    const spawn = makeSpawnAgentTool({
      model: fake([call("read_file", { path: "x.txt" })], observed), cwd: ROOT, registry: new ToolRegistry(), permissions: permission(),
      guardedWorker: { open: async () => ({
        isCurrent: () => current,
        read: async () => { current = false; return "must not reach model"; },
      }) },
    });
    await expect(spawn.run({ task: "Read." }, ctx())).rejects.toThrow("workspace changed");
    expect(observed).toHaveLength(1);
  });

  it("returns on timeout without freeing the slot of an uncooperative provider prematurely", async () => {
    const gate = new SpawnGate(1, 0);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const observed = vi.fn();
    const read = vi.fn(async () => "not executed");
    const spawn = makeSpawnAgentTool({
      model: { async generate() { observed(); await blocked; return { role: "model", parts: [call("read_file", { path: "x.txt" })] }; } },
      cwd: ROOT, registry: new ToolRegistry(), permissions: permission(), limits: { timeoutMs: 50 },
      guardedWorker: { gate, open: async () => ({ isCurrent: () => true, read }) },
    });
    try {
      await expect(spawn.run({ task: "Read." }, ctx())).rejects.toThrow("stopped");
      expect(observed).toHaveBeenCalledOnce();
      expect(gate.active).toBe(1);
      await expect(spawn.run({ task: "No spare slot." }, ctx())).rejects.toThrow("Too many agents");
      expect(read).not.toHaveBeenCalled();
    } finally {
      release();
      await vi.waitFor(() => expect(gate.active).toBe(0));
    }
  });
});
