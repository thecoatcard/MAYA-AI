import { describe, expect, it } from "vitest";
import { countsByTask } from "./useTasks.js";
import { normalizeRequest, reduceQuestions, EMPTY_QUESTIONS } from "./useQuestions.js";
import { normalizePlan, reducePlans, EMPTY_PLANS } from "./usePlans.js";
import { EMPTY_JOBS, reduceJobs } from "./useJobs.js";

describe("task approvals inbox", () => {
  it("counts pending permission / question / plan requests per task", () => {
    const q = reduceQuestions(EMPTY_QUESTIONS, { type: "request", req: normalizeRequest({ id: "q1", taskId: "t1", question: "Which?", options: [{ label: "A" }] })! });
    const p = reducePlans(EMPTY_PLANS, { type: "request", req: normalizePlan({ id: "p1", taskId: "t2", plan: "1. do" })! });
    const c = countsByTask([{ id: "x", taskId: "t1", tool: "bash", risk: "exec", args: {} }, { id: "y", tool: "bash", risk: "exec", args: {} }], q.entries, p.entries);
    expect(c).toEqual({ t1: 2, t2: 1 });
  });
  it("resolved or cancelled entries stop counting", () => {
    let q = reduceQuestions(EMPTY_QUESTIONS, { type: "request", req: normalizeRequest({ id: "q1", taskId: "t1", question: "Which?", options: [{ label: "A" }] })! });
    q = reduceQuestions(q, { type: "cancel", id: "q1" });
    expect(countsByTask([], q.entries, [])).toEqual({});
  });
  it("requests keep their taskId so the chat hooks can leave them alone", () => {
    expect(normalizeRequest({ id: "q", taskId: "t9", question: "?" })!.taskId).toBe("t9");
    expect(normalizePlan({ id: "p", taskId: "t9", plan: "x" })!.taskId).toBe("t9");
    expect(normalizePlan({ id: "p", plan: "x" })!.taskId).toBeUndefined();
  });
});

describe("jobs events (sidecar shapes)", () => {
  const info = (o: any = {}) => ({ id: "j1", command: "npm run dev", workspace: "C:/w", cwd: ".", status: "running", exitCode: null, startedAt: 5, outputLength: 0, ...o });
  it("started adds the job, output appends to its tail, exited updates the status", () => {
    let s = reduceJobs(EMPTY_JOBS, { type: "event", data: { type: "started", job: info() } });
    expect(s.jobs[0]).toMatchObject({ id: "j1", status: "running", command: "npm run dev" });
    s = reduceJobs(s, { type: "event", data: { type: "output", jobId: "j1", text: "ready\n", cursor: 6 } });
    s = reduceJobs(s, { type: "event", data: { type: "output", jobId: "j1", text: "more\n", cursor: 11 } });
    expect(s.jobs[0]!.tail).toBe("ready\nmore\n");
    s = reduceJobs(s, { type: "event", data: { type: "exited", job: info({ status: "exited", exitCode: 0, endedAt: 9 }) } });
    expect(s.jobs[0]).toMatchObject({ status: "exited", exitCode: 0, endedAt: 9, tail: "ready\nmore\n" });
  });
  it("output for an unknown job is ignored", () => {
    expect(reduceJobs(EMPTY_JOBS, { type: "event", data: { type: "output", jobId: "nope", text: "x", cursor: 1 } })).toBe(EMPTY_JOBS);
  });
  it("reapplies newer job lifecycle events after an older list response", () => {
    const started = { type: "started", job: info() };
    const state = reduceJobs(EMPTY_JOBS, { type: "event", data: started });
    const recovered = reduceJobs(state, { type: "list", jobs: [], concurrent: [started] });
    expect(recovered.jobs[0]).toMatchObject({ id: "j1", status: "running" });
    const exited = { type: "exited", job: info({ status: "exited", exitCode: 0 }) };
    expect(reduceJobs(recovered, { type: "list", jobs: [info()], concurrent: [exited] }).jobs[0]?.status).toBe("exited");
  });
  it("does not replace or duplicate live output when a late snapshot overlaps it", () => {
    let s = reduceJobs(EMPTY_JOBS, { type: "event", data: { job: info() } });
    s = reduceJobs(s, { type: "output", id: "j1", text: "abc", cursor: 3 });
    s = reduceJobs(s, { type: "event", data: { type: "output", jobId: "j1", text: "cde", cursor: 5 } });
    s = reduceJobs(s, { type: "output", id: "j1", text: "abc", cursor: 3 });
    expect(s.jobs[0]?.tail).toBe("abcde");
    s = reduceJobs(s, { type: "event", data: { type: "output", jobId: "j1", text: "de", cursor: 5 } });
    expect(s.jobs[0]?.tail).toBe("abcde");
  });
  it("distinguishes temporary Jobs failures from unsupported API and preserves last known jobs", () => {
    const state = reduceJobs(EMPTY_JOBS, { type: "list", jobs: [info()] });
    expect(reduceJobs(state, { type: "unavailable", unsupported: false })).toMatchObject({ available: true, loadError: "temporary", jobs: [{id: "j1"}] });
    expect(reduceJobs(EMPTY_JOBS, { type: "unavailable", unsupported: true })).toMatchObject({ available: false, loadError: "unsupported" });
    expect(reduceJobs(reduceJobs(state, {type: "unavailable"}), {type: "list", jobs: []}).loadError).toBeUndefined();
  });
  it("jobs.list result shape {jobs:[JobInfo]} is understood", () => {
    const s = reduceJobs(EMPTY_JOBS, { type: "list", jobs: { jobs: [info({ id: "a" }), info({ id: "b", status: "killed" })] } });
    expect(s.jobs.map((j) => [j.id, j.status])).toEqual([["a", "running"], ["b", "killed"]]);
    expect(s.available).toBe(true);
  });
});
