import { describe, expect, it } from "vitest";
import type { Step, Turn } from "../hooks/useTurns.js";
import { endedDuration, readTurnPhase } from "./turnActivity.js";

const thinking: Step = { id: "model", kind: "thinking", title: "Private fixture", detail: "Never show this", status: "running", startedAt: 100 };
const tool: Step = { id: "read", kind: "tool", tool: "read_file", title: "Read", status: "running", startedAt: 200 };
const run = (steps: Step[] = [], patch: Partial<Turn> = {}): Turn => ({ id: "t", steps, startedAt: 80, done: false, ...patch });

describe("chat turn phase", () => {
  it("uses a neutral phase before the first actual model/tool signal", () => {
    expect(readTurnPhase(run())).toEqual({ phase: "preparing" });
  });
  it("reports active thinking without any raw title or model detail", () => {
    expect(readTurnPhase(run([thinking]))).toEqual({ phase: "thinking" });
  });
  it("does not call a completed model step live thinking", () => {
    expect(readTurnPhase(run([{ ...thinking, status: "done" }]))).toEqual({ phase: "working" });
  });
  it("prefers the active tool over an earlier still-open stream", () => {
    expect(readTurnPhase(run([thinking, tool]), { streaming: true })).toMatchObject({ phase: "working", activity: "Read file step" });
  });
  it("uses Writing reply when text is streaming and no tool is active", () => {
    expect(readTurnPhase(run([thinking]), { streaming: true })).toEqual({ phase: "writing" });
  });
  it("prioritizes waiting for the actual input or approval", () => {
    expect(readTurnPhase(run([tool]), { streaming: true, waiting: true })).toEqual({ phase: "needs-input" });
  });
  it("uses Run ended instead of implying success or replaying a stale approval", () => {
    expect(readTurnPhase(run([tool], { done: true }), { streaming: true, waiting: true })).toEqual({ phase: "ended" });
  });
  it("shows a duration only with a valid recorded start and end", () => {
    expect(endedDuration(run([], { endedAt: 120 }))).toBeUndefined();
    expect(endedDuration(run([], { done: true }))).toBeUndefined();
    expect(endedDuration(run([], { done: true, endedAt: 60 }))).toBeUndefined();
    expect(endedDuration(run([], { done: true, endedAt: 120 }))).toBe(40);
  });
});
