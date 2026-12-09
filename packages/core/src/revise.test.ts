import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, MAX_REVISIONS, Permissions, ToolRegistry, applyPatch, type Message, type ModelProvider, type Tool } from "./index.js";

const schema = z.object({ to: z.string(), format: z.enum(["plain", "professional", "custom"]).default("plain"), theme: z.enum(["indigo", "emerald", "slate", "sunset"]).optional(), accent: z.string().optional() });
const mk = (run: Tool["run"] = async () => "sent"): Tool => ({ name: "send", description: "", risk: "external", schema, run, editable: ["format", "theme", "accent"] });

describe("applyPatch", () => {
  const t = mk();
  it("merges editable keys, re-validates, and drops a stale accent when only the theme changes", () => {
    const r = applyPatch(t, { to: "a@b.co", format: "professional", accent: "#112233" }, { theme: "emerald" });
    expect(r).toMatchObject({ ok: true, args: { to: "a@b.co", format: "professional", theme: "emerald" } });
    expect((r as any).args.accent).toBeUndefined();
    expect((applyPatch(t, { to: "a@b.co" }, { theme: "sunset", accent: "#00ff00" }) as any).args).toMatchObject({ theme: "sunset", accent: "#00ff00" });
  });
  it("rejects unknown keys, bad accent, bad enum, non-editable keys and tools without editable", () => {
    expect(applyPatch(t, { to: "x" }, { to: "evil@x.co" }).ok).toBe(false);
    expect(applyPatch(t, { to: "x" }, { accent: "red" }).ok).toBe(false);
    expect(applyPatch(t, { to: "x" }, { accent: "#12345" }).ok).toBe(false);
    expect(applyPatch(t, { to: "x" }, { theme: "neon" }).ok).toBe(false);
    expect(applyPatch({ ...t, editable: ["theme"] }, { to: "x" }, { format: "custom" }).ok).toBe(false);
    expect(applyPatch({ schema }, { to: "x" }, { theme: "slate" }).ok).toBe(false);
  });
  it("fails when the merged args no longer satisfy the schema", () => {
    expect(applyPatch(t, { to: 5 }, { theme: "slate" }).ok).toBe(false);
  });
});

/** Model that calls `send` n times (one per reply) and then answers; records what it saw as tool results. */
function scripted(n: number, seen: string[]): ModelProvider {
  let i = 0;
  return {
    generate: async (req): Promise<Message> => {
      const last = req.messages.at(-1);
      for (const p of last?.parts ?? []) if (p.type === "result") seen.push(p.output);
      return i++ < n ? { role: "model", parts: [{ type: "call", id: `c${i}`, name: "send", args: { to: "a@b.co", format: "professional" } }] } : { role: "model", parts: [{ type: "text", text: "done" }] };
    },
  };
}
const agentFor = (tool: Tool, ask: any, model: ModelProvider, extra: object = {}) =>
  new Agent({ model, tools: new ToolRegistry([tool]), permissions: new Permissions(ask), system: "", ctx: { cwd: "." }, compaction: false, ...extra });

describe("agent: allow with patch / revise", () => {
  it("allow + patch runs the tool with the patched args and the result mentions the final format/theme", async () => {
    const run = vi.fn(async () => "sent");
    const seen: string[] = [];
    const a = agentFor(mk(run), async () => ({ decision: "allow", patch: { theme: "emerald" } }), scripted(1, seen));
    await a.send("go");
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ to: "a@b.co", format: "professional", theme: "emerald" }), expect.anything());
    expect(seen[0]).toMatch(/format=professional, theme=emerald/);
  });
  it("an invalid stored patch is an error result and the tool does not run", async () => {
    const run = vi.fn(async () => "sent");
    const seen: string[] = [];
    await agentFor(mk(run), async () => ({ decision: "allow", patch: { to: "x@y.co" } }), scripted(1, seen)).send("go");
    expect(run).not.toHaveBeenCalled();
    expect(seen[0]).toMatch(/Not editable|Invalid patch/);
  });
  it("legacy string decisions still work", async () => {
    const run = vi.fn(async () => "sent");
    await agentFor(mk(run), async () => "allow", scripted(1, [])).send("go");
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("revise: tool not run, non-error result with the exact guidance text, loop continues, onToolEnd says revised", async () => {
    const run = vi.fn(async () => "sent");
    const seen: string[] = [];
    const ends: any[] = [];
    const a = agentFor(mk(run), async () => ({ decision: "revise", feedback: { text: "make it casual", scope: "design" } }), scripted(1, seen), { onToolEnd: (_n: string, _a: unknown, info: any) => ends.push(info) });
    const out = await a.send("go");
    expect(out).toBe("done");
    expect(run).not.toHaveBeenCalled();
    expect(seen[0]).toBe('The user did NOT approve sending yet and asked for changes (scope: design): "make it casual". Revise the email accordingly - for design/theme changes keep the content, for content changes keep the style unless told otherwise - then call gmail_preview again and request approval with gmail_send. Do not send without a new approval.');
    const res = a.history.flatMap((m) => m.parts).find((p) => p.type === "result") as any;
    expect(res.isError).toBeUndefined();
    expect(ends[0]).toMatchObject({ ok: true, revised: true, feedback: "make it casual" });
  });
  it("revise without feedback text is a plain denial", async () => {
    const seen: string[] = [];
    await agentFor(mk(), async () => ({ decision: "revise" }), scripted(1, seen)).send("go");
    expect(seen[0]).toBe("User denied this action.");
  });
  it("revision rounds do not consume maxSteps; after the cap the model is told to stop and ask", async () => {
    const seen: string[] = [];
    const ask = vi.fn(async () => ({ decision: "revise" as const, feedback: { text: "again" } }));
    // maxSteps 3 but 6 revisions + final answer must still work
    const a = agentFor(mk(), ask, scripted(6, seen), { maxSteps: 3 });
    expect(await a.send("go")).toBe("done");
    expect(ask).toHaveBeenCalledTimes(6);
    seen.length = 0;
    const b = agentFor(mk(), ask, scripted(MAX_REVISIONS + 1, seen), { maxSteps: 100 });
    await b.send("go");
    expect(seen.slice(0, MAX_REVISIONS).every((s) => s.startsWith("The user did NOT approve"))).toBe(true);
    expect(seen[MAX_REVISIONS]).toMatch(/limit of 8 revision rounds.*ask in chat/);
  });
  it("feedback is length-capped before reaching the model", async () => {
    const seen: string[] = [];
    await agentFor(mk(), async () => ({ decision: "revise", feedback: { text: "x".repeat(5000) } }), scripted(1, seen)).send("go");
    expect(seen[0].length).toBeLessThan(2600);
  });
});
