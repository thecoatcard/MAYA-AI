import { describe, expect, it, vi } from "vitest";
import { replyOnce } from "./approval.js";
import { countsByTask } from "./useTasks.js";
import { normalizeRequest, reduceQuestions, EMPTY_QUESTIONS } from "./useQuestions.js";
import { normalizePlan, reducePlans, EMPTY_PLANS } from "./usePlans.js";
import { EMPTY_JOBS, reduceJobs } from "./useJobs.js";

describe("task approvals inbox", () => {
  it.each(["permission.reply", "composio.connect.reply"] as const)("waits for %s acknowledgement and allows explicit retry", async (method) => {
    const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const pending = new Set<string>(), accepted = vi.fn(), failed = vi.fn();
    const submit = () => replyOnce(pending, { request }, method, { id: "p" }, accepted, failed);
    await Promise.all([submit(), submit()]);
    expect(request).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    await submit();
    expect(request).toHaveBeenCalledTimes(2);
    expect(accepted).toHaveBeenCalledOnce();
  });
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

  it("counts a pending Composio connection prompt as task input", () => {
    const counts = countsByTask([], [], [], [{ id: "c1", taskId: "t1", toolkit: "slack", appName: "Slack" }]);
    expect(counts).toEqual({ t1: 1 });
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
  it("jobs.list result shape {jobs:[JobInfo]} is understood", () => {
    const s = reduceJobs(EMPTY_JOBS, { type: "list", jobs: { jobs: [info({ id: "a" }), info({ id: "b", status: "killed" })] } });
    expect(s.jobs.map((j) => [j.id, j.status])).toEqual([["a", "running"], ["b", "killed"]]);
    expect(s.available).toBe(true);
  });
});
