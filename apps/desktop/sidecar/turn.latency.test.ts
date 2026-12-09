import { describe, expect, it } from "vitest";
import { TurnTracker } from "./turn.js";

describe("turn.end latency stats", () => {
  it("adds ttftMs (first reply) and cachedTokens (summed) only when known", () => {
    const ev: any[] = [];
    const t = new TurnTracker("t1", (e, d) => ev.push([e, d]));
    t.usage({ outputTokens: 10, cachedTokens: 40 }, 500, 321.4);
    t.usage({ outputTokens: 5, cachedTokens: 60 }, 500, 900);
    t.end();
    expect(ev.at(-1)[1]).toMatchObject({ ttftMs: 321, cachedTokens: 100, outputTokens: 15, turns: 2 });
    const ev2: any[] = [];
    const t2 = new TurnTracker("t2", (e, d) => ev2.push([e, d]));
    t2.usage({ outputTokens: 1 }, 10);
    t2.end();
    expect("ttftMs" in ev2.at(-1)[1] || "cachedTokens" in ev2.at(-1)[1]).toBe(false);
  });
});
