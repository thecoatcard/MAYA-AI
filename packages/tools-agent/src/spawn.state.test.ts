import { describe, expect, it, vi } from "vitest";
import { AgentManager, Permissions, ToolRegistry, type AgentDetail, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { z } from "zod";
import { makeSpawnAgentTool, SpawnGate } from "./spawn.js";

const text = (body: string): Message => ({ role: "model", parts: [{ type: "text", text: body }] });
const setup = (model: ModelProvider) => ({ model, registry: new ToolRegistry(), permissions: new Permissions(async () => "allow", ["read"]), cwd: "construction-workspace" });
const declaredAgent = (model: string) => {
  const manager = new AgentManager();
  const detail = { name: "fixture", body: "Fixture only.", scope: "user", ceiling: "manual", model, maxSteps: 2 } as AgentDetail;
  vi.spyOn(manager, "load").mockReturnValue(detail);
  return manager;
};

describe("delegation request boundaries (synthetic)", () => {
  it("releases the slot at the generic deadline even when a provider ignores abort", async () => {
    let captured: AbortSignal | undefined;
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockImplementationOnce(r => { captured = r.signal; return new Promise<Message>(() => {}); })
      .mockResolvedValueOnce(text("queued fixture completed"));
    const spawn = makeSpawnAgentTool({ ...setup({ generate }), limits: { concurrent: 1, queued: 1, timeoutMs: 25 } });
    const first = spawn.run({ task: "wait fixture" }, { cwd: "live-context-fixture" });
    const second = spawn.run({ task: "queued fixture" }, { cwd: "live-context-fixture" });
    await expect(first).resolves.toContain("[partial: time limit]");
    expect(captured?.aborted).toBe(true);
    await expect(second).resolves.toContain("queued fixture completed");
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("uses the current host workspace for generic delegation", async () => {
    const read: Tool = { name: "fixture-read", description: "mock only", risk: "read", schema: z.object({}), run: vi.fn(async (_a, ctx) => ctx.cwd) };
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockResolvedValueOnce({ role: "model", parts: [{ type: "call", id: "r", name: read.name, args: {} }] })
      .mockImplementationOnce(async req => text(req.messages.flatMap(m => m.parts).find(p => p.type === "result")?.output ?? ""));
    const spawn = makeSpawnAgentTool({ ...setup({ generate }), registry: new ToolRegistry([read]) });
    await expect(spawn.run({ task: "return workspace" }, { cwd: "request-workspace" })).resolves.toContain("request-workspace");
    expect(read.run).toHaveBeenCalledWith({}, expect.objectContaining({ cwd: "request-workspace" }));
  });

  it("rejects unresolved custom model instead of using the parent provider", async () => {
    const generate = vi.fn<ModelProvider["generate"]>().mockResolvedValue(text("parent used"));
    const spawn = makeSpawnAgentTool({ ...setup({ generate }), agents: declaredAgent("fixture-explicit-model") });
    await expect(spawn.run({ task: "t", agent: "fixture" }, { cwd: "ctx" })).rejects.toThrow("configured model is unavailable");
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps the tail of custom context within the public input cap", async () => {
    const generate = vi.fn<ModelProvider["generate"]>().mockResolvedValue(text("done"));
    const spawn = makeSpawnAgentTool({ ...setup({ generate }), agents: declaredAgent("inherit") });
    const args = { task: "t", agent: "fixture", context: "x".repeat(16_000) + " END-OF-CONTEXT" };
    expect(spawn.schema.safeParse(args).success).toBe(true);
    expect(spawn.schema.safeParse({ ...args, context: "x".repeat(20_001) }).success).toBe(false);
    await spawn.run(args, { cwd: "ctx" });
    expect(JSON.stringify(generate.mock.calls[0][0].messages)).toContain("END-OF-CONTEXT");
  });

  it("keeps the exact cancellation reason for queued and pre-aborted delegation", async () => {
    const gate = new SpawnGate(1, 1);
    const ctl = new AbortController();
    const reason = new Error("distinct queued timeout");
    await gate.acquire();
    const queued = gate.acquire(ctl.signal);
    ctl.abort(reason);
    await expect(queued).rejects.toBe(reason);
    await expect(gate.acquire(ctl.signal)).rejects.toBe(reason);
    gate.release();
    expect(gate.active).toBe(0);
  });
});
