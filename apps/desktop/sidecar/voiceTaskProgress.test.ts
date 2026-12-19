import { afterEach, expect, it, vi } from "vitest";
import { VoiceTaskProgress, voiceTaskFollowUp } from "./voiceTaskProgress.js";
afterEach(() => vi.useRealTimers());

it("keeps checklist milestones separate from the count of tool actions", () => {
  const tracker = new VoiceTaskProgress({ signal: new AbortController().signal, isCurrent: () => true, publishAudio() {} });
  tracker.observe("todos", { todos: [{ status: "pending" }, { status: "pending" }] });
  tracker.observe("step", { id: "first", kind: "tool", tool: "read_file", status: "done" });
  expect(tracker.summary).toBe("The file read action finished.");
  tracker.observe("todos", { todos: [{ status: "completed" }, { status: "pending" }] });
  expect(tracker.summary).toBe("1 of 2 checklist steps are complete.");
  tracker.stop();
});

const audio = { pcmBase64: "AAA=", sampleRate: 24_000 };
const step = (id: string, status: string, tool = "create_pdf") =>
  ({ id, status, tool, kind: "tool", detail: "private filename", args: { path: "private" } });

it("speaks observed milestones only, coalesces fast steps, and separates pending approval from execution", async () => {
  vi.useFakeTimers();
  const speak = vi.fn(async (_text: string, _signal: AbortSignal) => audio);
  const publishAudio = vi.fn();
  const progress = new VoiceTaskProgress({ signal: new AbortController().signal, isCurrent: () => true, synthesize: speak, publishAudio });
  try {
    progress.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls[0]?.[0]).toMatch(/starting your task/);
    progress.observe("step", step("a", "running"));
    progress.observe("turn.progress", { phase: "authorization", message: "SECRET do not speak" });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(String(speak.mock.calls[1]?.[0])).toMatch(/need your input/);
    progress.observe("step", step("a", "denied"));
    progress.observe("step", step("b", "done", "create_docx"));
    progress.observe("step", step("b", "done", "create_docx"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(String(speak.mock.calls[2]?.[0])).toMatch(/Word document step finished. 1 step/);
    expect(JSON.stringify(speak.mock.calls.map(call => call[0]))).not.toMatch(/SECRET|private/);
    expect(publishAudio).toHaveBeenCalledTimes(3);
  } finally { progress.stop(); }
});

it("does not publish stale speech after interruption while still tracking the real task", async () => {
  let release!: (v: typeof audio) => void;
  const speak = vi.fn(() => new Promise<typeof audio>(resolve => { release = resolve; }));
  const publishAudio = vi.fn();
  const progress = new VoiceTaskProgress({ signal: new AbortController().signal, isCurrent: () => true, synthesize: speak, publishAudio });
  try {
    progress.start();
    await Promise.resolve();
    progress.silence();
    progress.observe("step", step("done", "done"));
    expect(progress.summary).toMatch(/PDF step finished/);
    release(audio);
    await Promise.resolve();
    await Promise.resolve();
    expect(publishAudio).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledOnce();
  } finally { progress.stop(); }
});

it("never treats approvals, unrelated questions, or compound instructions as continuations", () => {
  for (const text of ["Add exercises.", "Continue from the last successful step", "Make it better"]) {
    expect(voiceTaskFollowUp(text)).toBe(true);
  }
  for (const text of ["Yes", "Go ahead and send the email", "Add exercises and send it", "Delete it", "What time is it?"]) {
    expect(voiceTaskFollowUp(text)).toBe(false);
  }
});
