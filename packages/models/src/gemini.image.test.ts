import { describe, expect, it, vi } from "vitest";

let sent: any;
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: async (a: any) => { sent = a; return { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }; } };
  },
}));
import { gemini } from "./gemini.js";
import { fallbackPool, classify, type Slot } from "./pool.js";

describe("gemini image parts", () => {
  it("maps image parts to inlineData {mimeType,data}; a part without data becomes a text placeholder", async () => {
    await gemini({ apiKey: "k-test-000000" }).generate({
      system: "", tools: [],
      messages: [{ role: "user", parts: [{ type: "text", text: "look" }, { type: "image", mime: "image/png", name: "a.png", data: "QUJD" }, { type: "image", mime: "image/png", name: "old.png", ref: "x" }] }],
    });
    const parts = sent.contents[0].parts;
    expect(parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: "QUJD" } });
    expect(parts[2]).toEqual({ text: "[image: old.png, omitted]" });
  });
});

describe("pool: media errors are MODEL errors", () => {
  const slot = (id: string, model: string, provider: Slot["provider"]): Slot => ({ id, keyId: "k1", model, provider });
  it("classifies unsupported media / mime errors as model", () => {
    for (const m of ["Unsupported MIME type: image/webp", "This model does not support image input", "Invalid media type for inline data"]) expect(classify(Object.assign(new Error(m), { status: 400 }))).toBe("model");
  });
  it("fails over from a model that rejects images to the next model", async () => {
    const reject = { generate: async () => { throw Object.assign(new Error("400 INVALID_ARGUMENT: Unsupported MIME type for this model"), { status: 400 }); } };
    const good = { generate: async () => ({ role: "model" as const, parts: [{ type: "text" as const, text: "sees it" }] }) };
    const p = fallbackPool([slot("a", "m1", reject), slot("b", "m2", good)]);
    const r = await p.generate({ system: "", tools: [], messages: [{ role: "user", parts: [{ type: "image", mime: "image/png", data: "QUJD" }] }] });
    expect((r.parts[0] as any).text).toBe("sees it");
  });
});
