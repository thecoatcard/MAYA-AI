import { describe, expect, it } from "vitest";
import { reduceTodos, todoCounts } from "./todos.js";

const ev = (...s: Array<[string, string]>) => ({ todos: s.map(([content, status]) => ({ content, status })) });

describe("todos reducer + counter", () => {
  it("each event replaces the previous list and the counter follows", () => {
    let t = reduceTodos([], ev(["a", "in_progress"], ["b", "pending"], ["c", "pending"], ["d", "pending"]));
    expect(todoCounts(t)).toEqual({ done: 0, total: 4, active: 0 });
    t = reduceTodos(t, ev(["a", "completed"], ["b", "in_progress"], ["c", "pending"], ["d", "pending"]));
    expect(todoCounts(t)).toEqual({ done: 1, total: 4, active: 1 });
    t = reduceTodos(t, ev(["a", "completed"], ["b", "completed"]));
    expect(todoCounts(t)).toEqual({ done: 2, total: 2, active: -1 });
  });
  it("replaces even when only the status changes (new array identity)", () => {
    const a = reduceTodos([], ev(["a", "pending"]));
    expect(reduceTodos(a, ev(["a", "pending"]))).not.toBe(a);
  });
  it("drops malformed payloads and rows", () => {
    expect(reduceTodos([{ content: "x", status: "pending" }], undefined)).toEqual([]);
    expect(reduceTodos([], { todos: [null, { content: 3 }, { content: "ok" }] })).toEqual([{ content: "ok", status: "pending" }]);
  });
});
