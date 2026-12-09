import { describe, expect, it, vi } from "vitest";

let sent: any;
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: async (a: any) => { sent = a; return { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }; } };
  },
}));
import { gemini } from "./gemini.js";

describe("gemini replay without provider payload", () => {
  it("adds the thought-signature bypass to the first function call only (needed after failover/resume)", async () => {
    await gemini({ apiKey: "k", model: "m" }).generate({
      system: "", tools: [],
      messages: [{ role: "model", parts: [{ type: "call", id: "1", name: "a", args: {} }, { type: "call", id: "2", name: "b", args: {} }] }],
    });
    const parts = sent.contents[0].parts;
    expect(parts[0].thoughtSignature).toBe("skip_thought_signature_validator");
    expect(parts[1].thoughtSignature).toBeUndefined();
  });
});
