import { describe, expect, it } from "vitest";
import { EMPTY_TASKS, MAX_OUTPUT, canCancel, canStart, clipOutput, elapsedMs, friendlyTaskError, modeBlurb, needsInputCount, normalizeStep, normalizeTask, reduceTasks, runningCount, sortTasks, todoProgress, type TasksState } from "./tasks.js";

const t = (o: any = {}) => ({ id: "a", title: "A", status: "running", createdAt: 1, startedAt: 10, todos: [], ...o });
const withTask = (o: any = {}): TasksState => reduceTasks(EMPTY_TASKS, { type: "list", tasks: [t(o)] });

it("marks an unavailable Tasks snapshot separately from an actual empty list", () => {
  const failed = reduceTasks(EMPTY_TASKS, { type: "list", tasks: null });
  expect(failed).toMatchObject({ loaded: true, available: true, listFailed: true, tasks: [] });
  expect(reduceTasks(failed, { type: "list", tasks: [] })).toMatchObject({ loaded: true, available: true, listFailed: false, tasks: [] });
  expect(reduceTasks(withTask(), { type: "list", tasks: null }).tasks).toHaveLength(1);
});

describe("normalize", () => {
  it("rejects payloads without an id and fills defaults", () => {
    expect(normalizeTask({ title: "x" })).toBeNull();
    const n = normalizeTask({ id: "z", status: "weird" })!;
    expect(n.status).toBe("queued");
    expect(n.todos).toEqual([]);
  });
  it("keeps task remediation and an opaque support ID, not old task diagnostic text", () => {
    const error = { kind: "models_quota", title: "Daily quota reached", message: "Daily limit used.",
      hint: "Try later.", retryable: true, retryAfterMs: 240_000, requestId: "support-fixture-123", detail: "old fixture trace" };
    expect(normalizeTask(t({ status: "failed", error }))?.error).toEqual({
      kind: "models_quota", title: error.title, message: error.message, hint: error.hint, retryable: true,
      retryAfterMs: 240_000, requestId: error.requestId,
    });
    expect(normalizeTask(t({ status: "running", error }))?.error).toBeUndefined();
  });
  it("waitingForUser follows the waiting-input status", () => {
    expect(normalizeTask({ id: "z", status: "waiting-input" })!.waitingForUser).toBe(true);
  });
  it("steps keep known statuses and default to running", () => {
    expect(normalizeStep({ id: "s", name: "bash", status: "denied" })!.status).toBe("denied");
    expect(normalizeStep({ id: "s", status: "???" })!.status).toBe("running");
    expect(normalizeStep({ name: "x" })).toBeNull();
  });
});

describe("reduceTasks", () => {
  it("applies authoritative task output reset and cannot reintroduce stale snapshot or duplicate replacement", () => {
    let s = withTask();
    s = reduceTasks(s, { type: "output", taskId: "a", text: "discarded", revision: 1 });
    s = reduceTasks(s, { type: "output", taskId: "a", text: "", replace: true, revision: 2 });
    s = reduceTasks(s, { type: "detail", id: "a", task: t({ output: "discarded", outputRevision: 1 }) });
    expect(s.detail.a.output).toBe("");
    const text = { type: "output" as const, taskId: "a", text: "replacement", revision: 3 };
    s = reduceTasks(s, text);
    s = reduceTasks(s, text);
    expect(s.detail.a.output).toBe("replacement");
  });
  it("list marks loaded; non-array only marks loaded", () => {
    expect(reduceTasks(EMPTY_TASKS, { type: "list", tasks: null }).loaded).toBe(true);
    expect(withTask().tasks).toHaveLength(1);
  });
  it("update upserts and keeps the prompt from earlier payloads", () => {
    let s = withTask({ prompt: "do it" });
    s = reduceTasks(s, { type: "update", task: { id: "a", title: "A2", status: "done", finishedAt: 20 } });
    expect(s.tasks[0]).toMatchObject({ title: "A2", status: "done", prompt: "do it" });
    s = reduceTasks(s, { type: "update", task: { id: "b", title: "B", status: "queued" } });
    expect(s.tasks.map((x) => x.id)).toEqual(["b", "a"]);
  });
  it("tasks.get detail replaces steps/output; step events upsert in place; output appends", () => {
    let s = withTask();
    s = reduceTasks(s, { type: "detail", id: "a", task: { ...t(), steps: [{ id: "s1", name: "read_file", status: "running" }], output: "hi " } });
    s = reduceTasks(s, { type: "step", taskId: "a", step: { id: "s1", name: "read_file", status: "done", ms: 5 } });
    s = reduceTasks(s, { type: "step", taskId: "a", step: { id: "s2", name: "bash", status: "running" } });
    s = reduceTasks(s, { type: "output", taskId: "a", text: "there" });
    expect(s.detail.a!.steps.map((x) => [x.id, x.status])).toEqual([["s1", "done"], ["s2", "running"]]);
    expect(s.detail.a!.output).toBe("hi there");
    expect(s.detail.a!.loaded).toBe(true);
  });
  it("events for a task whose detail is not loaded yet still accumulate", () => {
    const s = reduceTasks(withTask(), { type: "output", taskId: "a", text: "x" });
    expect(s.detail.a).toMatchObject({ output: "x", loaded: false });
  });
  it("a re-run clears the previous log", () => {
    let s = withTask({ status: "done", startedAt: 10, finishedAt: 20 });
    s = reduceTasks(s, { type: "output", taskId: "a", text: "old" });
    s = reduceTasks(s, { type: "update", task: t({ status: "running", startedAt: 99 }) });
    expect(s.detail.a!.output).toBe("");
    expect(s.detail.a!.steps).toEqual([]);
  });
  it("remove drops the task and its detail", () => {
    let s = reduceTasks(withTask(), { type: "output", taskId: "a", text: "x" });
    s = reduceTasks(s, { type: "remove", id: "a" });
    expect(s.tasks).toEqual([]);
    expect(s.detail.a).toBeUndefined();
  });
  it("output is capped on a line boundary", () => {
    const big = "line\n".repeat(MAX_OUTPUT);
    const c = clipOutput(big);
    expect(c.length).toBeLessThanOrEqual(MAX_OUTPUT);
    expect(c.startsWith("line")).toBe(true);
  });
  it("unavailable backend is a state, not a crash", () => {
    expect(reduceTasks(EMPTY_TASKS, { type: "unavailable" })).toMatchObject({ available: false, loaded: true });
  });
});

describe("helpers", () => {
  it("sorts active first, then queued, then finished (newest first)", () => {
    const l = [t({ id: "d1", status: "done", startedAt: 5 }), t({ id: "r", status: "running", startedAt: 1 }), t({ id: "q", status: "queued", startedAt: undefined, createdAt: 50 }), t({ id: "d2", status: "failed", startedAt: 9 })].map((x) => normalizeTask(x)!);
    expect(sortTasks(l).map((x) => x.id)).toEqual(["r", "q", "d2", "d1"]);
  });
  it("action availability", () => {
    expect(canStart("queued") && canStart("done") && canStart("failed") && canStart("cancelled")).toBe(true);
    expect(canStart("running") || canStart("waiting-input")).toBe(false);
    expect(canCancel("running") && canCancel("waiting-input") && canCancel("queued")).toBe(true);
    expect(canCancel("done")).toBe(false);
  });
  it("todo progress and counts", () => {
    const x = normalizeTask(t({ todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] }))!;
    expect(todoProgress(x)).toEqual({ done: 1, total: 2, pct: 50 });
    const list = [x, normalizeTask(t({ id: "w", status: "waiting-input" }))!];
    expect(runningCount(list)).toBe(2);
    expect(needsInputCount(list)).toBe(1);
  });
  it("elapsed: running ticks with now, finished is fixed", () => {
    expect(elapsedMs({ status: "running", startedAt: 1000 }, 4000)).toBe(3000);
    expect(elapsedMs({ status: "done", startedAt: 1000, finishedAt: 2500 }, 99999)).toBe(1500);
    expect(elapsedMs({ status: "queued" }, 5)).toBeUndefined();
  });
  it("friendly errors", () => {
    expect(friendlyTaskError(new Error("Too many tasks (max 3 running)"))).toMatch(/3 tasks running/);
    expect(friendlyTaskError(new Error("already running"))).toMatch(/already running/);
    expect(friendlyTaskError("boom")).toMatch(/boom/);
    expect(friendlyTaskError(new Error("unknown method: tasks.list"))).toMatch(/not available/);
  });
  it("mode blurbs flag auto-approval modes", () => {
    expect(modeBlurb("manual").auto).toBe(false);
    expect(modeBlurb("auto-edit").auto).toBe(true);
    expect(modeBlurb("allow-all").auto).toBe(true);
    expect(modeBlurb("plan").text).toMatch(/plan/i);
    expect(modeBlurb("manual").text).toMatch(/Approvals appear here/);
  });
});
