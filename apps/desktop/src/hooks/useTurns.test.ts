import { describe, expect, it } from "vitest";
import { reduceTurns, type TurnsState } from "./useTurns.js";

const run = (evs: [string, any][], s: TurnsState = {}) => evs.reduce((a, [e, d]) => reduceTurns(a, e, d, 9000), s);

describe("reduceTurns", () => {
  it("keeps immediate rows with their owner even when the summary fails and rejects late updates", () => {
    const rows = [{ sender: "example", date: "today", subject: "one", preview: "sample" }];
    const state = run([
      ["turn.start", { turnId: "a" }], ["turn.start", { turnId: "b" }],
      ["turn.progress", { turnId: "a", message: "Retrieved", phase: "processing", rows }],
      ["turn.end", { turnId: "b", outcome: "completed" }],
      ["turn.end", { turnId: "a", outcome: "failed", timings: { totalMs: 300 } }],
      ["turn.progress", { turnId: "a", message: "Late", phase: "processing", rows: [] }],
    ]);
    expect(state.a).toMatchObject({ done: true, messages: rows, outcome: "failed", timings: { totalMs: 300 } });
    expect(state.b.messages).toBeUndefined();
  });
  it("ignores events without turnId and unknown events", () => {
    expect(run([["step", { id: "a" }], ["text", { text: "x" }]])).toEqual({});
  });
  it("tracks start, step updates by id, and end", () => {
    const s = run([
      ["turn.start", { turnId: "t1", startedAt: 1000 }],
      ["step", { turnId: "t1", id: "a", kind: "thinking", title: "Thinking", detail: "hm", status: "running", startedAt: 1100 }],
      ["step", { turnId: "t1", id: "a", kind: "thinking", title: "Thinking", detail: "hmm more", status: "done", startedAt: 1100, endedAt: 1500 }],
      ["step", { turnId: "t1", id: "b", kind: "tool", tool: "bash", title: "ls", status: "running", startedAt: 1600 }],
      ["turn.end", { turnId: "t1", endedAt: 4000, steps: 2, turns: 1, outputTokens: 40, tokensPerSec: 4 }],
    ]);
    const t = s.t1!;
    expect(t.steps).toHaveLength(2);
    expect(t.steps[0]).toMatchObject({ detail: "hmm more", status: "done", endedAt: 1500 });
    expect(t.steps[1]).toMatchObject({ status: "unreported", endedAt: 4000 });
    expect(t.done).toBe(true);
    expect(t.stats).toEqual({ steps: 2, turns: 1, outputTokens: 40, tokensPerSec: 4 });
  });
  it("creates a turn from a step without turn.start", () => {
    const s = run([["step", { turnId: "t9", id: "a", kind: "tool", tool: "glob", title: "x", status: "running", startedAt: 5 }]]);
    expect(s.t9).toMatchObject({ done: false, startedAt: 5 });
  });
  it("voice turns are never running", () => {
    const s = run([["step", { turnId: "voice:1", id: "a", kind: "tool", tool: "glob", title: "x", status: "done", startedAt: 5 }]]);
    expect(s["voice:1"]).toMatchObject({ done: true, voice: true });
  });
  it("chat.done closes turns that never got turn.end", () => {
    const s = run([["turn.start", { turnId: "t1", startedAt: 1 }], ["step", { turnId: "t1", id: "a", kind: "tool", title: "x", status: "running", startedAt: 2 }], ["chat.done", {}]]);
    expect(s.t1).toMatchObject({ done: true, endedAt: 9000 });
    expect(s.t1!.steps[0]!.status).toBe("unreported");
  });
  it("keeps denied status and returns same state for no-ops", () => {
    const s = run([["step", { turnId: "t1", id: "a", kind: "tool", title: "x", status: "denied", startedAt: 2 }]]);
    expect(s.t1!.steps[0]!.status).toBe("denied");
    expect(reduceTurns(s, "nothing", {})).toBe(s);
  });
});

it("keeps verified file cards on completed turns and ignores late duplicates",()=>{
  const file={id:"file-1",path:"reports/brief.pdf",size:345,sha256:"a".repeat(64)};
  const event={turnId:"r",phase:"artifact",message:"Saved",rows:[file]};
  const state=run([["turn.start",{turnId:"r"}],["turn.progress",event],["turn.progress",event],["turn.end",{turnId:"r"}]]);
  expect(state.r?.files).toEqual([file]);
  expect(state.r?.messages).toBeUndefined();
  expect(reduceTurns(state,"turn.progress",event)).toBe(state);
});
