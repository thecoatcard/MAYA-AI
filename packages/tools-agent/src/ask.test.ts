import { describe, expect, it } from "vitest";
import { Agent, Permissions, ToolRegistry, buildSystemPrompt, type Answer, type Message, type ModelProvider, type Question, type ToolContext } from "@coatcard/core";
import { makeAskUserTool, askUserSchema, ASK_USER_DESCRIPTION } from "./ask.js";

const tool = makeAskUserTool();
const run = (args: unknown, ask?: (q: Question) => Promise<Answer>) => tool.run(askUserSchema.parse(args), { cwd: ".", ask } as ToolContext);

describe("ask_user", () => {
  it("is read risk and its description says when to ask and when not", () => {
    expect(tool.risk).toBe("read");
    for (const w of ["ambiguous", "irreversible", "FIRST", "DO NOT ask", "ONE question", "(Recommended)"]) expect(ASK_USER_DESCRIPTION).toContain(w);
  });
  it("single option, mapping value back to label", async () => {
    let seen: Question | undefined;
    const out = await run({ question: "Which format?", options: [{ label: "PDF (Recommended)", value: "pdf" }, { label: "DOCX" }] }, async (q) => { seen = q; return { selected: ["pdf"] }; });
    expect(out).toBe("User selected: PDF (Recommended)");
    expect(seen).toMatchObject({ question: "Which format?", allowFreeText: false });
  });
  it("multi-select", async () => {
    expect(await run({ question: "q", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }, async () => ({ selected: ["A", "B"] }))).toBe("User selected: A, B");
  });
  it("free text (default allowed without options), capped at 4000 chars", async () => {
    let seen: Question | undefined;
    expect(await run({ question: "What topic?" }, async (q) => { seen = q; return { text: "  the moon  " }; })).toBe("User answered: the moon");
    expect(seen?.allowFreeText).toBe(true);
    const long = await run({ question: "q" }, async () => ({ text: "x".repeat(9000) }));
    expect(long.length).toBeLessThan(4100);
  });
  it("skip / cancelled / empty / throwing ask", async () => {
    for (const a of [{ cancelled: true }, {}, { text: "  " }]) expect(await run({ question: "q" }, async () => a)).toMatch(/skipped/);
    expect(await run({ question: "q" }, async () => { throw new Error("x"); })).toMatch(/skipped/);
  });
  it("no ctx.ask: error text telling the model to assume", async () => {
    expect(await run({ question: "q" })).toMatch(/^Error:.*assumption/);
  });
  it("validation", () => {
    expect(askUserSchema.safeParse({ question: "" }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "x".repeat(501) }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "q", options: Array.from({ length: 7 }, (_, i) => ({ label: `o${i}` })) }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "q", options: [{ label: "x".repeat(81) }] }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "q", options: [{ label: "a", description: "d".repeat(201) }] }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "q", allowFreeText: false }).success).toBe(false);
    expect(askUserSchema.safeParse({ question: "q", allowFreeText: false, options: [{ label: "a" }] }).success).toBe(true);
  });
  it("integrates with the agent loop and the system prompt carries the guidance", async () => {
    let n = 0;
    const seenResults: string[] = [];
    const model: ModelProvider = {
      generate: async (req) => {
        if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "c1", name: "ask_user", args: { question: "Which?", options: [{ label: "A" }, { label: "B" }] } }] } as Message;
        for (const m of req.messages) for (const p of m.parts) if (p.type === "result") seenResults.push(p.output);
        return { role: "model", parts: [{ type: "text", text: "done" }] } as Message;
      },
    };
    const agent = new Agent({ model, tools: new ToolRegistry([tool]), permissions: new Permissions(async () => "deny"), system: "", compaction: false, ctx: { cwd: ".", ask: async () => ({ selected: ["B"] }) } });
    expect(await agent.send("do it")).toBe("done");
    expect(seenResults).toEqual(["User selected: B"]);
    expect(buildSystemPrompt({ cwd: "/w" })).toContain("ask with ask_user");
  });
});
