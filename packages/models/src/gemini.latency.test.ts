import { describe, expect, it, vi } from "vitest";

const calls: any[] = [];
let behavior: (cfg: any) => any = () => ({});
let constructed = 0;
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor() { constructed++; }
    models = { generateContent: async (a: any) => { calls.push(a.config); return behavior(a.config); } };
  },
}));
import { gemini } from "./gemini.js";

const reply = { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 64 } };
const req = { system: "", messages: [], tools: [] };
const reject = () => Object.assign(new Error("thinking level is not supported"), { status: 400 });

describe("gemini latency settings", () => {
  it("thinking:false sends the cheap level/budget, true the high one, undefined the model default", async () => {
    calls.length = 0; behavior = () => reply;
    await gemini({ apiKey: "k1", model: "gemini-3.8-flash" }).generate({ ...req, thinking: false });
    await gemini({ apiKey: "k1", model: "gemini-3.8-flash" }).generate({ ...req, thinking: true });
    await gemini({ apiKey: "k1", model: "gemini-2.5-flash" }).generate({ ...req, thinking: false });
    await gemini({ apiKey: "k1", model: "gemini-3.8-flash" }).generate(req);
    expect(calls.map((c) => c.thinkingConfig)).toEqual([
      { includeThoughts: true, thinkingLevel: "LOW" },
      { includeThoughts: true, thinkingLevel: "HIGH" },
      { includeThoughts: true, thinkingBudget: 1024 },
      { includeThoughts: true },
    ]);
  });

  it("a rejected level degrades to summaries-only, then to nothing; never a hard failure, remembered per model", async () => {
    calls.length = 0;
    behavior = (cfg) => { if (cfg.thinkingConfig?.thinkingLevel) throw reject(); return reply; };
    const g = gemini({ apiKey: "k1", model: "gemini-3.1-pro" });
    await g.generate({ ...req, thinking: false });
    expect(calls.map((c) => c.thinkingConfig)).toEqual([{ includeThoughts: true, thinkingLevel: "LOW" }, { includeThoughts: true }]);
    await g.generate({ ...req, thinking: true });
    expect(calls.at(-1).thinkingConfig).toEqual({ includeThoughts: true }); // level not retried
    calls.length = 0;
    behavior = (cfg) => { if (cfg.thinkingConfig) throw reject(); return reply; };
    await gemini({ apiKey: "k1", model: "gemini-3.2-flash" }).generate({ ...req, thinking: false });
    expect(calls.map((c) => !!c.thinkingConfig)).toEqual([true, true, false]);
  });

  it("maps cachedContentTokenCount to usage.cachedTokens and reuses one client per key", async () => {
    behavior = () => reply;
    const before = constructed;
    const m = await gemini({ apiKey: "k-cache", model: "a" }).generate(req);
    await gemini({ apiKey: "k-cache", model: "b" }).generate(req);
    expect(m.usage).toEqual({ inputTokens: 100, cachedTokens: 64 });
    expect(constructed - before).toBe(1);
  });
});
