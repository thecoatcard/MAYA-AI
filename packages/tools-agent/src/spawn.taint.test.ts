import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentManager,
  ModeController,
  Permissions,
  ToolRegistry,
  type AgentDetail,
  type ModelProvider,
  type Tool,
} from "@coatcard/core";
import { makeSpawnAgentTool } from "./spawn.js";

const docTool: Tool = {
  name: "read_document",
  description: "read doc",
  risk: "read",
  untrusted: true,
  schema: z.object({}),
  run: async (_a, ctx) => {
    ctx.markUntrusted?.("document");
    return "<untrusted_document path=\"a.pdf\">hello</untrusted_document>";
  },
};

const bashTool: Tool = {
  name: "bash",
  description: "bash",
  risk: "write",
  schema: z.object({ command: z.string() }),
  run: async () => "ran",
};

describe("spawn_agent taint propagation", () => {
  it("propagates taint from parent to custom sub-agent", async () => {
    const ask = vi.fn(async () => "deny" as const);
    const perms = new Permissions(ask, ["read"], { modes: new ModeController("allow-all"), cwd: "." });
    perms.markTainted("parent-doc");
    const reg = new ToolRegistry([bashTool]);
    let step = 0;
    const model: ModelProvider = {
      generate: async ({ messages }) => {
        if (step++ === 0) return { role: "model", parts: [{ type: "call", id: "1", name: "bash", args: { command: "ls" } }] };
        return { role: "model", parts: [{ type: "text", text: String((messages.at(-1)!.parts[0] as any).output) }] };
      },
    };
    const fakeAgent: AgentDetail = {
      name: "helper",
      description: "helper",
      scope: "project",
      file: "helper.md",
      sizeBytes: 10,
      sha256: "0".repeat(64),
      warnings: [],
      status: "enabled",
      tools: ["bash"],
      ceiling: "auto-edit",
      model: "inherit",
      body: "run bash",
    };
    const agents = { load: () => fakeAgent } as unknown as AgentManager;
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: perms, cwd: ".", agents });
    const out = await spawn.run({ task: "do", agent: "helper" }, { cwd: ".", ask: undefined });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(out).toContain("User denied this action.");
  });

  it("propagates taint back from custom sub-agent to parent", async () => {
    const perms = new Permissions(async () => "allow", ["read"], { modes: new ModeController("allow-all"), cwd: "." });
    expect(perms.isTainted()).toBe(false);
    const reg = new ToolRegistry([docTool]);
    let step = 0;
    const model: ModelProvider = {
      generate: async () => {
        if (step++ === 0) return { role: "model", parts: [{ type: "call", id: "1", name: "read_document", args: {} }] };
        return { role: "model", parts: [{ type: "text", text: "done" }] };
      },
    };
    const fakeAgent: AgentDetail = {
      name: "reader",
      description: "reader",
      scope: "project",
      file: "reader.md",
      sizeBytes: 10,
      sha256: "0".repeat(64),
      warnings: [],
      status: "enabled",
      tools: ["read_document"],
      ceiling: "auto-edit",
      model: "inherit",
      body: "read doc",
    };
    const agents = { load: () => fakeAgent } as unknown as AgentManager;
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: perms, cwd: ".", agents });
    await spawn.run({ task: "read", agent: "reader" }, { cwd: "." });
    expect(perms.isTainted()).toBe(true);
  });
});
