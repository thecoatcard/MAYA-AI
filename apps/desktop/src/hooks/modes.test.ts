import { describe, expect, it } from "vitest";
import { ALLOW_ALL_POINTS, MODES, isMode, modeInfo, nextMode } from "../lib/modes.js";
import { INITIAL_MODE, reduceMode } from "./useMode.js";
import { approvalChip, canAllowPrefix, prefixLabel } from "../lib/permissions.js";
import { reduceTurns } from "./useTurns.js";
import { isPlanBlock, MAX_OUTPUT_CHARS, reduceOutputs, stepOutputKey } from "./useToolOutput.js";
import { canRevise, EMPTY_PLANS, firstPendingPlan, normalizePlan, normalizePlanTrace, reducePlans, type PlanState } from "./usePlans.js";
import { EMPTY_JOBS, normalizeJob, normalizeStatus, reduceJobs, runningCount } from "./useJobs.js";

describe("modes", () => {
  it("cycles manual -> auto-edit -> plan and skips allow-all", () => {
    expect(nextMode("manual")).toBe("auto-edit");
    expect(nextMode("auto-edit")).toBe("plan");
    expect(nextMode("plan")).toBe("manual");
    expect(nextMode("allow-all")).toBe("manual");
  });
  it("describes every mode and flags allow-all as a warning", () => {
    expect(MODES.map((m) => m.id)).toEqual(["manual", "auto-edit", "plan", "allow-all"]);
    expect(modeInfo("allow-all").warn).toBe(true);
    expect(modeInfo("plan").warn).toBeUndefined();
    expect(isMode("plan")).toBe(true);
    expect(isMode("yolo")).toBe(false);
    expect(ALLOW_ALL_POINTS.join(" ")).toMatch(/external/i);
    expect(ALLOW_ALL_POINTS.join(" ")).toMatch(/restart/i);
  });
  it("reduceMode applies valid events and ignores junk", () => {
    let s = reduceMode(INITIAL_MODE, { type: "event", mode: "plan", reason: "user" });
    expect(s).toMatchObject({ mode: "plan", reason: "user" });
    s = reduceMode(s, { type: "event", mode: "bogus" });
    expect(s.mode).toBe("plan");
    s = reduceMode(s, { type: "pending", mode: "allow-all" });
    expect(s.pending).toBe("allow-all");
    s = reduceMode(s, { type: "failed", message: "nope" });
    expect(s).toMatchObject({ mode: "plan", pending: undefined, error: "nope", unsupported: false });
    expect(reduceMode(s, { type: "failed", message: "", unsupported: true }).unsupported).toBe(true);
    expect(reduceMode(s, { type: "event", mode: "manual" }).error).toBeUndefined();
  });
});

describe("permission helpers", () => {
  it("builds the auto-approved chip only for mode/rule approvals", () => {
    expect(approvalChip("mode:auto-edit")?.text).toBe("auto-approved · Auto-edit");
    expect(approvalChip("mode:allow-all")?.text).toBe("auto-approved · Allow all");
    expect(approvalChip("rule")?.text).toMatch(/rule/);
    expect(approvalChip("user")).toBeNull();
    expect(approvalChip(undefined)).toBeNull();
  });
  it("offers a prefix only for non-destructive, non-external shell calls", () => {
    expect(canAllowPrefix("bash", "exec", "git diff")).toBe(true);
    expect(canAllowPrefix("bash", "destructive", "rm")).toBe(false);
    expect(canAllowPrefix("bash", "external", "curl")).toBe(false);
    expect(canAllowPrefix("write_file", "write", "git diff")).toBe(false);
    expect(canAllowPrefix("bash", "exec", "")).toBe(false);
    expect(canAllowPrefix("bash", "exec", undefined)).toBe(false);
    expect(prefixLabel("git diff")).toBe("git diff …");
  });
  it("turn reducer keeps approvedBy and ignores unknown values", () => {
    let t = reduceTurns({}, "turn.start", { turnId: "t", startedAt: 1 }, 1);
    t = reduceTurns(t, "step", { turnId: "t", id: "s", kind: "tool", tool: "bash", title: "bash", status: "running", startedAt: 2, approvedBy: "mode:auto-edit" }, 2);
    expect(t.t!.steps[0]!.approvedBy).toBe("mode:auto-edit");
    t = reduceTurns(t, "step", { turnId: "t", id: "s", status: "done", endedAt: 3 }, 3);
    expect(t.t!.steps[0]!.approvedBy).toBe("mode:auto-edit"); // kept across updates
    t = reduceTurns(t, "step", { turnId: "t", id: "u", kind: "tool", title: "x", approvedBy: "weird" }, 4);
    expect(t.t!.steps[1]!.approvedBy).toBeUndefined();
  });
});

describe("tool output", () => {
  it("appends chunks per step and tracks stderr", () => {
    let s = reduceOutputs({}, "tool.output", { id: "a", stream: "stdout", text: "one\n" });
    s = reduceOutputs(s, "tool.output", { id: "a", stream: "stderr", text: "two\n" });
    s = reduceOutputs(s, "tool.output", { id: "b", text: "x" });
    expect(s.a).toEqual({ text: "one\ntwo\n", truncated: false, hasErr: true });
    expect(s.b!.hasErr).toBe(false);
  });
  it("does not blend output from separate turns reusing a step ID", () => {
    let state = reduceOutputs({}, "tool.output", { id: "same", turnId: "one", text: "first" });
    state = reduceOutputs(state, "tool.output", { id: "same", turnId: "two", text: "second" });
    expect(state[stepOutputKey("same", "one")]?.text).toBe("first");
    expect(state[stepOutputKey("same", "two")]?.text).toBe("second");
    expect(state.same).toBeUndefined();
  });
  it("ignores other events and malformed payloads", () => {
    const s = {};
    expect(reduceOutputs(s, "step", { id: "a", text: "x" })).toBe(s);
    expect(reduceOutputs(s, "tool.output", { text: "x" })).toBe(s);
    expect(reduceOutputs(s, "tool.output", { id: "a", text: "" })).toBe(s);
  });
  it("caps the buffer and keeps the tail", () => {
    let s = {};
    const line = "0123456789".repeat(9) + "\n"; // 91 chars
    for (let i = 0; i < 400; i++) s = reduceOutputs(s, "tool.output", { id: "a", text: line });
    const o = (s as any).a;
    expect(o.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    expect(o.truncated).toBe(true);
    expect(o.text.startsWith("0123456789")).toBe(true);
  });
  it("recognises the plan-mode block message", () => {
    expect(isPlanBlock("Plan mode is active: only read-only tools are allowed.")).toBe(true);
    expect(isPlanBlock("ENOENT")).toBe(false);
    expect(isPlanBlock(undefined)).toBe(false);
  });
});

describe("plans reducer", () => {
  const req = normalizePlan({ id: "p1", plan: "## Plan\n1. do it", turnId: "t" })!;
  const add = (s: PlanState, r = req) => reducePlans(s, { type: "request", req: r });
  it("validates payloads", () => {
    expect(normalizePlan(null)).toBeNull();
    expect(normalizePlan({ id: "x", plan: "  " })).toBeNull();
    expect(normalizePlan({ plan: "x" })).toBeNull();
  });
  it("queues, ignores duplicates, resolves once", () => {
    let s = add(add(EMPTY_PLANS));
    expect(s.entries).toHaveLength(1);
    expect(firstPendingPlan(s)?.req.id).toBe("p1");
    s = reducePlans(s, { type: "sending", id: "p1" });
    expect(s.entries[0]!.sending).toBe(true);
    s = reducePlans(s, { type: "failed", id: "p1", message: "boom" });
    expect(s.entries[0]).toMatchObject({ sending: false, error: "boom", status: "pending" });
    s = reducePlans(s, { type: "resolved", id: "p1", decision: "approve-auto-edit" });
    expect(s.entries[0]).toMatchObject({ status: "resolved", decision: "approve-auto-edit", error: undefined });
    expect(firstPendingPlan(s)).toBeUndefined();
    expect(reducePlans(s, { type: "cancel", id: "p1" }).entries[0]!.status).toBe("resolved"); // resolved entries stay resolved
  });
  it("cancel marks a pending plan cancelled; reset clears", () => {
    let s = add(EMPTY_PLANS);
    s = reducePlans(s, { type: "cancel", id: "p1" });
    expect(s.entries[0]!.status).toBe("cancelled");
    expect(reducePlans(s, { type: "reset" })).toBe(EMPTY_PLANS);
    expect(reducePlans(EMPTY_PLANS, { type: "reset" })).toBe(EMPTY_PLANS);
  });
  it("stores backend timing and keeps expired reviews from becoming approved", () => {
    const at = "2026-12-14T15:00:00.000Z";
    const req = normalizePlan({ id: "p1", plan: "fixture", requestedAt: at })!;
    const base = add(EMPTY_PLANS, req);
    const trace = normalizePlanTrace({ id: "p1", decision: "expired", resolvedAt: at })!;
    const expired = reducePlans(base, trace);
    expect(expired.entries[0]).toMatchObject({ req: { requestedAt: Date.parse(at) }, outcome: "expired", status: "cancelled", resolvedAt: Date.parse(at) });
    expect(reducePlans(expired, { type: "resolved", id: "p1", decision: "approve-manual" })).toEqual(expired);
    expect(normalizePlanTrace({ id: "p1", decision: "approve-auto-edit", resolvedAt: "invalid" })).toBeNull();
  });
  it("revise needs non-empty feedback within the cap", () => {
    expect(canRevise("")).toBe(false);
    expect(canRevise("   ")).toBe(false);
    expect(canRevise("skip the refactor")).toBe(true);
    expect(canRevise("x".repeat(2001))).toBe(false);
  });
});

describe("jobs reducer", () => {
  it("normalises statuses and jobs", () => {
    expect(normalizeStatus("running")).toBe("running");
    expect(normalizeStatus("stopped")).toBe("killed");
    expect(normalizeStatus("error")).toBe("failed");
    expect(normalizeStatus("exited")).toBe("exited");
    expect(normalizeJob({})).toBeNull();
    expect(normalizeJob({ id: 7, command: "npm run dev", status: "running", startedAt: 5 })).toMatchObject({ id: "7", command: "npm run dev", status: "running", startedAt: 5 });
  });
  it("is unavailable until something answers, then upserts events", () => {
    expect(EMPTY_JOBS.available).toBe(false);
    let s = reduceJobs(EMPTY_JOBS, { type: "list", jobs: { jobs: [{ id: "a", command: "x", status: "running" }] } });
    expect(s.available).toBe(true);
    expect(runningCount(s.jobs)).toBe(1);
    s = reduceJobs(s, { type: "event", data: { job: { id: "a", command: "x", status: "exited", exitCode: 0 } } });
    expect(s.jobs).toHaveLength(1);
    expect(s.jobs[0]).toMatchObject({ status: "exited", exitCode: 0 });
    s = reduceJobs(s, { type: "event", data: { id: "b", command: "y", status: "running", tail: "hi" } }); // flat payload
    expect(s.jobs[0]!.id).toBe("b");
    s = reduceJobs(s, { type: "output", id: "b", text: "hello" });
    expect(s.jobs[0]!.tail).toBe("hello");
  });
  it("an event makes the panel available even if list failed; unavailable hides it", () => {
    let s = reduceJobs(EMPTY_JOBS, { type: "unavailable" });
    expect(s).toMatchObject({ available: false, checked: true });
    s = reduceJobs(s, { type: "event", data: { job: { id: "z", command: "c", status: "running" } } });
    expect(s.available).toBe(true);
    expect(reduceJobs(EMPTY_JOBS, { type: "event", data: { nothing: true } })).toBe(EMPTY_JOBS);
    expect(reduceJobs(EMPTY_JOBS, { type: "list", jobs: "nope" }).available).toBe(false);
  });
});
