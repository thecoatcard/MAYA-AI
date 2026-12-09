import { describe, expect, it, vi } from "vitest";

const calls: any[] = [];
let behavior: (cfg: any) => any = () => ({});
const rejectThinking = () => Object.assign(new Error("Thinking config is not supported for this model"), { status: 400 });
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (a: any) => { calls.push(a.config); return behavior(a.config); },
      generateContentStream: async (a: any) => {
        calls.push(a.config);
        const r = behavior(a.config);
        return (async function* () { for (const c of r.chunks) yield c; })();
      },
    };
  },
}));
import { gemini } from "./gemini.js";
import { fallbackPool, type Slot } from "./pool.js";

const reply = {
  candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "plan A", thought: true }, { text: "answer", thoughtSignature: "sig" }] } }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 7 },
};
const req = { system: "", messages: [], tools: [] };

describe("gemini thinking", () => {
  it("generate: requests thought summaries, fills thoughts + usage, keeps raw intact, thoughts not in parts", async () => {
    calls.length = 0; behavior = () => reply;
    const m = await gemini({ apiKey: "k", model: "gemini-2.5-flash" }).generate(req);
    expect(calls[0].thinkingConfig).toEqual({ includeThoughts: true });
    expect(m.thoughts).toBe("plan A");
    expect(m.parts).toEqual([{ type: "text", text: "answer" }]);
    expect(m.usage).toEqual({ inputTokens: 10, outputTokens: 5, thoughtTokens: 7 });
    expect((m.raw as any).parts[1].thoughtSignature).toBe("sig");
  });
  it("thinking:true raises the budget/level per model family", async () => {
    calls.length = 0; behavior = () => reply;
    await gemini({ apiKey: "k", model: "gemini-2.5-pro" }).generate({ ...req, thinking: true });
    await gemini({ apiKey: "k", model: "gemini-3.8-flash" }).generate({ ...req, thinking: true });
    expect(calls[0].thinkingConfig).toMatchObject({ includeThoughts: true, thinkingBudget: 8192 });
    expect(calls[1].thinkingConfig).toMatchObject({ includeThoughts: true, thinkingLevel: "HIGH" });
  });
  it("thinkingConfig 400: retries once without it and remembers per model", async () => {
    calls.length = 0;
    behavior = (cfg) => { if (cfg.thinkingConfig) throw rejectThinking(); return reply; };
    const g = gemini({ apiKey: "k", model: "old" });
    expect((await g.generate(req)).parts).toHaveLength(1);
    expect(calls.map((c) => !!c.thinkingConfig)).toEqual([true, false]);
    await g.generate(req);
    expect(calls.map((c) => !!c.thinkingConfig)).toEqual([true, false, false]); // not sent again
    // an unrelated 400 still fails
    behavior = () => { throw Object.assign(new Error("bad schema"), { status: 400 }); };
    await expect(gemini({ apiKey: "k", model: "x" }).generate(req)).rejects.toThrow("bad schema");
  });
  it("stream: emits thought deltas separately from text, usage from last chunk; retry-without on 400", async () => {
    calls.length = 0;
    behavior = (cfg) => {
      if (cfg.thinkingConfig) throw rejectThinking();
      return { chunks: [
        { candidates: [{ content: { parts: [{ text: "hm", thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: " ok", thought: true }, { text: "Hi" }] } }] },
        { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "!" }] } }], usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 2 } },
      ] };
    };
    const ds: any[] = [];
    const m = await gemini({ apiKey: "k", model: "m" }).stream!(req, (d) => ds.push(d));
    expect(ds).toEqual([{ type: "thought", text: "hm" }, { type: "thought", text: " ok" }, { type: "text", text: "Hi" }, { type: "text", text: "!" }]);
    expect(m.thoughts).toBe("hm ok");
    expect(m.parts).toEqual([{ type: "text", text: "Hi!" }]);
    expect(m.usage).toEqual({ outputTokens: 3, thoughtTokens: 2 });
    expect(calls.map((c) => !!c.thinkingConfig)).toEqual([true, false]);
  });
});

describe("pool passthrough", () => {
  it("passes thought deltas through and resets after thought-only output", async () => {
    let n = 0;
    const flaky = { generate: async () => ({ role: "model" as const, parts: [] }), stream: async (_r: any, on: any) => {
      on({ type: "thought", text: "t" });
      if (n++ === 0) throw Object.assign(new Error("x"), { status: 503 });
      on({ type: "text", text: "ok" });
      return { role: "model" as const, parts: [{ type: "text" as const, text: "ok" }], thoughts: "t" };
    } };
    const slots: Slot[] = [{ id: "a", keyId: "k", model: "m1", provider: flaky }, { id: "b", keyId: "k", model: "m2", provider: flaky }];
    const ds: any[] = [];
    const m = await fallbackPool(slots).stream!(req, (d) => ds.push(d));
    expect(ds).toEqual([{ type: "thought", text: "t" }, { type: "reset" }, { type: "thought", text: "t" }, { type: "text", text: "ok" }]);
    expect(m.thoughts).toBe("t");
  });
  it("non-streaming slot: its thoughts surface as a thought delta", async () => {
    const p: Slot["provider"] = { generate: async () => ({ role: "model", parts: [{ type: "text", text: "a" }], thoughts: "why" }) };
    const ds: any[] = [];
    await fallbackPool([{ id: "a", keyId: "k", model: "m", provider: p }]).stream!(req, (d) => ds.push(d));
    expect(ds).toEqual([{ type: "thought", text: "why" }, { type: "text", text: "a" }]);
  });
});
