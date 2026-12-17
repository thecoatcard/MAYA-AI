import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Permissions, ToolRegistry, buildSystemPrompt, EMAIL_GUIDANCE, type Message, type ModelProvider, type Tool, type ToolPreview } from "./index.js";

const pv: ToolPreview = { kind: "email", to: "a@b.co", subject: "S", text: "t", html: "<p>t</p>" };
const calls = (name: string): ModelProvider => {
  let n = 0;
  return { generate: async (): Promise<Message> => (n++ === 0 ? { role: "model", parts: [{ type: "call", id: "1", name, args: { s: "x" } }] } : { role: "model", parts: [{ type: "text", text: "done" }] }) };
};
const tool = (risk: Tool["risk"], preview?: Tool["preview"]): Tool => ({ name: "t", description: "", risk, schema: z.object({ s: z.string() }), run: async () => "ok", preview });
const run = async (t: Tool, ask: any) => {
  const a = new Agent({ model: calls("t"), tools: new ToolRegistry([t]), permissions: new Permissions(ask), system: "", ctx: { cwd: "." }, compaction: false });
  await a.send("go");
};

describe("Tool.preview", () => {
  it("is passed to the approval callback as the third argument", async () => {
    const ask = vi.fn(async () => "allow" as const);
    await run(tool("external", async () => pv), ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect((ask.mock.calls[0] as any[])[2]).toEqual(pv);
  });
  it("a throwing preview never breaks the call (undefined preview)", async () => {
    const ask = vi.fn(async () => "allow" as const);
    await run(tool("external", async () => { throw new Error("boom"); }), ask);
    expect((ask.mock.calls[0] as any[])[2]).toBeUndefined();
  });
  it("is not computed for auto-approved (read) tools", async () => {
    const prev = vi.fn(async () => pv);
    const ask = vi.fn(async () => "deny" as const);
    await run(tool("read", prev), ask);
    expect(prev).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });
  it("tools without preview still work with the 2-arg ask", async () => {
    const ask = vi.fn(async (_t: Tool, _a: unknown) => "allow" as const);
    await run(tool("write"), ask);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe("email guidance in the system prompt", () => {
  it("is in the stable prefix, byte-stable, and points at ask_user and gmail_preview", () => {
    const a = buildSystemPrompt({ cwd: "/w", includeEmailGuidance: true, dynamic: ["AAA"] });
    const b = buildSystemPrompt({ cwd: "/w", includeEmailGuidance: true, dynamic: ["BBB"] });
    expect(buildSystemPrompt({ cwd: "/w" })).not.toContain(EMAIL_GUIDANCE);
    expect(a).toContain(EMAIL_GUIDANCE);
    expect(EMAIL_GUIDANCE).toMatch(/ask_user/);
    expect(EMAIL_GUIDANCE).toMatch(/gmail_preview/);
    expect(EMAIL_GUIDANCE).toMatch(/Professional \(Recommended\) \/ Custom page \/ Plain text/);
    expect(a.indexOf(EMAIL_GUIDANCE)).toBeLessThan(a.indexOf("AAA"));
    expect(a.slice(0, a.indexOf("AAA"))).toBe(b.slice(0, b.indexOf("BBB")));
  });
});
