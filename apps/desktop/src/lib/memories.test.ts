import { describe, expect, it } from "vitest";
import { addMemory, filterMemories, parseTags, removeMemory, replaceMemory, sortMemories, sourceLabel, tagsToInput, validateMemory, type Memory } from "./memories.js";

const m = (id: string, text: string, createdAt: number | string, o: Partial<Memory> = {}): Memory => ({ id, text, createdAt, source: "user", ...o });

describe("memories", () => {
  it("parses tags: trims, lowercases, strips #, de-duplicates, caps at 5", () => {
    expect(parseTags(" Work, #Email ,work,\nstyle")).toEqual(["work", "email", "style"]);
    expect(parseTags("a,b,c,d,e,f,g")).toHaveLength(5);
    expect(parseTags("x".repeat(60))[0]).toHaveLength(30);
    expect(parseTags("")).toEqual([]);
    expect(tagsToInput(["a", "b"])).toBe("a, b");
  });
  it("sorts newest first and labels sources", () => {
    const l = [m("1", "a", 1), m("2", "b", Date.parse("2030-01-01")), m("3", "c", "2020-01-01")];
    expect(sortMemories(l).map((x) => x.id)).toEqual(["2", "3", "1"]);
    expect(sourceLabel("user")).toBe("You");
    expect(sourceLabel("agent")).toBe("Assistant");
  });
  it("filters by text or tag", () => {
    const l = [m("1", "Prefers short answers", 1, { tags: ["style"] }), m("2", "Finance team", 2, { tags: ["work"] })];
    expect(filterMemories(l, "short").map((x) => x.id)).toEqual(["1"]);
    expect(filterMemories(l, "wor").map((x) => x.id)).toEqual(["2"]);
    expect(filterMemories(l, "")).toBe(l);
  });
  it("validates text", () => {
    expect(validateMemory("   ")).toMatch(/Write something/);
    expect(validateMemory("x".repeat(2001))).toMatch(/under 2000/);
    expect(validateMemory("ok")).toBeNull();
  });
  it("optimistic list edits are pure", () => {
    const l = [m("1", "a", 1)];
    expect(addMemory(l, m("2", "b", 2)).map((x) => x.id)).toEqual(["2", "1"]);
    expect(addMemory(l, m("1", "dup", 3))).toBe(l);
    expect(replaceMemory(l, "1", m("1", "new", 1))[0]!.text).toBe("new");
    expect(removeMemory(l, "1")).toEqual([]);
    expect(l).toHaveLength(1);
  });
});
