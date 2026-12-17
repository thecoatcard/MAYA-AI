import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Permissions, ToolRegistry, type Message, type ModelProvider, type Tool } from "@coatcard/core";
import { makeDecideTool, makeSpawnAgentTool } from "./index.js";

const txt = (t: string): Message => ({ role: "model", parts: [{ type: "text", text: t }] });
const perms = new Permissions(async () => "allow");
const echo: Tool = { name: "echo", description: "", risk: "read", schema: z.object({}), run: async () => "e" };

describe("spawn_agent", () => {
  it("runs child with scoped tools, without spawn_agent", async () => {
    const seen: string[][] = [];
    const model: ModelProvider = {
      generate: async (r) => {
        seen.push(r.tools.map((t) => t.name));
        return txt("child done");
      },
    };
    const reg = new ToolRegistry([echo]);
    const spawn = makeSpawnAgentTool({ model, registry: reg, permissions: perms, cwd: "." });
    reg.add(spawn);
    const out = await spawn.run({ task: "t", tools: ["echo", "spawn_agent"] }, { cwd: "." });
    expect(out).toContain('<agent-result name="sub-agent">');
    expect(out).toContain("child done");
    expect(seen[0]).toContain("echo");
    expect(seen[0]).not.toContain("spawn_agent");
  });
});

describe("decide", () => {
  const input = { question: "q", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
  const good = JSON.stringify({ choice: "b", ranking: ["b", "a"], rationale: "r", confidence: 0.8 });
  it("retries once on malformed output", async () => {
    let n = 0;
    const t = makeDecideTool(async () => (n++ === 0 ? "nope" : "```json\n" + good + "\n```"));
    expect(JSON.parse(await t.run(input, { cwd: "." })).choice).toBe("b");
    expect(n).toBe(2);
  });
  it("fails after two bad replies", async () => {
    const t = makeDecideTool(async () => "{}");
    await expect(t.run(input, { cwd: "." })).rejects.toThrow(/malformed/);
  });
});
