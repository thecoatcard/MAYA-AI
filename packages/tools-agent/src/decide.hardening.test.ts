import { describe, expect, it } from "vitest";
import { makeDecideTool, parseDecision } from "./decide.js";

const ids = new Set(["a", "b", "c"]);
const input = { question: "q", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };

describe("decision parsing", () => {
  it("handles fences, prose with braces, and nested braces in strings", () => {
    const body = '{"choice":"b","ranking":["b","a"],"rationale":"use {curly} here","confidence":0.7}';
    expect(parseDecision("Sure {not json} here:\n```json\n" + body + "\n```", ids).choice).toBe("b");
    expect(parseDecision("prefix " + body + " suffix {x}", ids).rationale).toBe("use {curly} here");
  });
  it("normalizes confidence scale and repairs the ranking", () => {
    const d = parseDecision('{"choice":"c","ranking":["zzz","a","a"],"rationale":"r","confidence":85}', ids);
    expect(d.confidence).toBe(0.85);
    expect(d.ranking).toEqual(["c", "a", "b"]);
  });
  it("rejects unknown choices and garbage", () => {
    expect(() => parseDecision('{"choice":"zzz","ranking":[],"rationale":"r","confidence":1}', ids)).toThrow(/not an option id/);
    expect(() => parseDecision("no json", ids)).toThrow();
  });
  it("tool retries once on malformed output, then errors; rejects duplicate ids", async () => {
    let n = 0;
    const tool = makeDecideTool(async () => (n++ === 0 ? "oops" : '{"choice":"a","ranking":["a","b"],"rationale":"r","confidence":0.5}'));
    expect(JSON.parse(await tool.run(input, {} as any)).choice).toBe("a");
    await expect(makeDecideTool(async () => "").run(input, {} as any)).rejects.toThrow(/malformed/);
    expect(tool.schema.safeParse({ question: "q", options: [{ id: "a", label: "x" }, { id: "a", label: "y" }] }).success).toBe(false);
  });
});
