import { describe, expect, it } from "vitest";
import { fallbackPool, type Slot } from "./pool.js";
const req = { system: "", messages: [], tools: [] };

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
