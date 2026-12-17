import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Permissions, ToolRegistry, compactHistory, loadProjectInstructions, type Message, type ModelProvider } from "./index.js";

const txt = (role: "user" | "model", t: string): Message => ({ role, parts: [{ type: "text", text: t }] });
const perms = () => new Permissions(async () => "allow");

describe("compaction", () => {
  it("summarizes old turns, keeps recent, never splits call/result", async () => {
    const h: Message[] = [];
    for (let i = 0; i < 5; i++) {
      h.push(txt("user", `q${i} ` + "x".repeat(400)));
      h.push({ role: "model", parts: [{ type: "call", id: `c${i}`, name: "t", args: {} }], raw: { sig: i } });
      h.push({ role: "user", parts: [{ type: "result", id: `c${i}`, name: "t", output: "ok" }] });
      h.push(txt("model", `a${i}`));
    }
    const model: ModelProvider = { generate: async () => txt("model", "SUMMARY") };
    expect(await compactHistory(h, model, { thresholdTokens: 100, keepTurns: 2 })).toBe(true);
    expect((h[0].parts[0] as any).text).toContain("SUMMARY");
    expect((h[0].parts[1] as any).text).toContain("q3");
    expect(h.length).toBe(8);
    expect(h.some((m) => m.raw && (m.raw as any).sig < 3)).toBe(false);
    const ids = new Set(h.flatMap((m) => m.parts.filter((p) => p.type === "call").map((p: any) => p.id)));
    for (const p of h.flatMap((m) => m.parts)) if (p.type === "result") expect(ids.has(p.id)).toBe(true);
  });
  it("noop under threshold", async () => {
    const h = [txt("user", "hi")];
    expect(await compactHistory(h, { generate: async () => txt("model", "") }, {})).toBe(false);
  });
});

describe("agent features", () => {
  it("refuses an oversized indivisible user turn before any provider request", async () => {
    let calls = 0;
    const model: ModelProvider = { generate: async () => { calls++; return txt("model", "done"); } };
    const agent = new Agent({ model, tools: new ToolRegistry(), permissions: perms(), system: "", ctx: { cwd: "." }, compaction: { thresholdTokens: 5 } });
    await expect(agent.send("x".repeat(600_004))).rejects.toMatchObject({ code: "CONTEXT_TOO_LARGE", message: expect.stringContaining("Shorten the latest message") });
    expect(calls).toBe(0);
    const small = new Agent({ model, tools: new ToolRegistry(), permissions: perms(), system: "", ctx: { cwd: "." }, compaction: { thresholdTokens: 5 } });
    await expect(small.send("x".repeat(100))).resolves.toBe("done");
    expect(calls).toBe(1);
  });

  it("todo_write updates state and calls onTodos without assuming work is complete", async () => {
    let n = 0;
    let seen: any;
    const model: ModelProvider = {
      generate: async () =>
        n++ === 0
          ? { role: "model", parts: [{ type: "call", id: "1", name: "todo_write", args: { todos: [{ content: "a", status: "in_progress" }] } }] }
          : txt("model", "done"),
    };
    const a = new Agent({ model, tools: new ToolRegistry(), permissions: perms(), system: "", ctx: { cwd: "." }, onTodos: (t) => (seen = t) });
    expect(await a.send("go")).toBe("done");
    // A final answer is not evidence that the checklist item was completed.
    expect(seen).toEqual([{ content: "a", status: "in_progress" }]);
    expect(a.todos).toEqual(seen);
  });
  it("abort cancels send", async () => {
    const model: ModelProvider = {
      generate: ({ signal }) => new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new Error("Aborted")))),
    };
    const a = new Agent({ model, tools: new ToolRegistry(), permissions: perms(), system: "", ctx: { cwd: "." } });
    const p = a.send("x");
    setTimeout(() => a.abort(), 5);
    await expect(p).rejects.toThrow(/Abort/);
  });
  it("loads project instructions with COATCARD.md > AGENT.md > AGENTS.md precedence and 16 KiB cap", () => {
    const d = mkdtempSync(join(tmpdir(), "cc-"));
    expect(loadProjectInstructions(d)).toBe("");
    writeFileSync(join(d, "AGENTS.md"), "plural agents");
    expect(loadProjectInstructions(d)).toContain("plural agents");
    writeFileSync(join(d, "AGENT.md"), "be nice");
    expect(loadProjectInstructions(d)).toContain("be nice");
    expect(loadProjectInstructions(d)).not.toContain("plural agents");
    writeFileSync(join(d, "COATCARD.md"), "primary");
    expect(loadProjectInstructions(d)).toContain("primary");
    expect(loadProjectInstructions(d)).not.toContain("be nice");

    writeFileSync(join(d, "COATCARD.md"), "a".repeat(20 * 1024));
    const capped = loadProjectInstructions(d);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(capped).toContain("truncated to 16 KiB");
    expect(capped).toContain("COATCARD.md");
  });
});
