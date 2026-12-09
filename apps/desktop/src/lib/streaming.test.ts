import { describe, expect, it, vi } from "vitest";
import { createDeltaBatcher, isNearBottom, type Scheduler } from "./streaming.js";

function manual(): Scheduler & { tick(): void; count: number } {
  let cb: (() => void) | null = null;
  const s = {
    count: 0,
    request(f: () => void) { s.count++; cb = f; return s.count; },
    cancel() { cb = null; },
    tick() { const f = cb; cb = null; f?.(); },
  };
  return s;
}

describe("delta batcher", () => {
  it("coalesces many deltas into one apply per frame", () => {
    const s = manual(); const apply = vi.fn();
    const b = createDeltaBatcher<string>(apply, s);
    for (const c of ["a", "b", "c", "d"]) b.push("t1", c);
    expect(apply).not.toHaveBeenCalled();
    expect(s.count).toBe(1);
    s.tick();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith("t1", "abcd");
    b.push("t1", "e"); s.tick();
    expect(apply).toHaveBeenLastCalledWith("t1", "e");
    expect(apply).toHaveBeenCalledTimes(2);
  });
  it("flushes the previous key first when the key changes, preserving order", () => {
    const s = manual(); const calls: [string, string][] = [];
    const b = createDeltaBatcher<string>((k, t) => calls.push([k, t]), s);
    b.push("a", "1"); b.push("a", "2"); b.push("b", "3"); s.tick();
    expect(calls).toEqual([["a", "12"], ["b", "3"]]);
  });
  it("flush() applies synchronously and cancels the pending frame", () => {
    const s = manual(); const apply = vi.fn();
    const b = createDeltaBatcher<string>(apply, s);
    b.push("a", "x"); b.flush();
    expect(apply).toHaveBeenCalledWith("a", "x");
    expect(b.pending).toBe(false);
    s.tick();
    expect(apply).toHaveBeenCalledTimes(1);
    b.flush();
    expect(apply).toHaveBeenCalledTimes(1);
  });
  it("cancel() drops queued text", () => {
    const s = manual(); const apply = vi.fn();
    const b = createDeltaBatcher<string | undefined>(apply, s);
    b.push(undefined, "x"); b.cancel(); s.tick();
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("isNearBottom", () => {
  it("uses a slack threshold", () => {
    expect(isNearBottom(1000, 600, 400)).toBe(true);
    expect(isNearBottom(1000, 500, 400)).toBe(false);
    expect(isNearBottom(1000, 530, 400, 80)).toBe(true);
  });
});
