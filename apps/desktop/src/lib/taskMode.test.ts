import { describe, expect, it } from "vitest";
import { createModeParams, effectiveMode, needsAllowAllConfirm, setModeParams, taskModeLabel, taskModeLine } from "./taskMode.js";
import { canChangeMode, friendlyTaskError, normalizeTask, reduceTasks, EMPTY_TASKS } from "./tasks.js";
import { groupTasks } from "./sidebar/tasksList.js";

describe("per-task mode on create", () => {
  it("sends nothing when the user did not pick (the backend snapshots the global mode)", () => {
    expect(createModeParams(null, false)).toEqual({});
    expect(createModeParams(null, true)).toEqual({});
  });
  it("sends the picked mode", () => {
    expect(createModeParams("plan", false)).toEqual({ mode: "plan" });
    expect(createModeParams("auto-edit", false)).toEqual({ mode: "auto-edit" });
    expect(createModeParams("manual", false)).toEqual({ mode: "manual" });
  });
  it("Allow all is only sent with the confirmation flag", () => {
    expect(createModeParams("allow-all", false)).toMatchObject({ error: expect.stringMatching(/confirmation/) });
    expect(createModeParams("allow-all", true)).toEqual({ mode: "allow-all", confirmAllowAll: true });
    expect(createModeParams("sudo" as any, true)).toMatchObject({ error: expect.any(String) });
  });
  it("setMode params follow the same rules", () => {
    expect(setModeParams("t1", "plan", false)).toEqual({ id: "t1", mode: "plan" });
    expect(setModeParams("t1", "allow-all", true)).toEqual({ id: "t1", mode: "allow-all", confirmAllowAll: true });
    expect(setModeParams("t1", "allow-all", false)).toMatchObject({ error: expect.any(String) });
  });
  it("the picker shows the pick, else the global mode; Allow all asks first unless already on", () => {
    expect(effectiveMode(null, "auto-edit")).toBe("auto-edit");
    expect(effectiveMode("plan", "auto-edit")).toBe("plan");
    expect(needsAllowAllConfirm("allow-all", "manual")).toBe(true);
    expect(needsAllowAllConfirm("allow-all", "allow-all")).toBe(false);
    expect(needsAllowAllConfirm("plan", "manual")).toBe(false);
  });
});

describe("helper text follows the SELECTED task mode", () => {
  it("names the selected mode, not the global one", () => {
    expect(taskModeLine("manual")).toMatch(/^Manual for this task: /);
    expect(taskModeLine("auto-edit")).toMatch(/^Auto-edit for this task: File edits and Composio actions are approved automatically/);
    expect(taskModeLine("plan")).toMatch(/^Plan for this task: .*read-only/);
    expect(taskModeLine("allow-all")).toMatch(/^Allow all for this task: .*external and destructive actions.*auto-approved/);
    expect(taskModeLabel(undefined)).toBe("Manual");
    expect(taskModeLabel("plan")).toBe("Plan");
  });
});

describe("task summaries carry their mode", () => {
  it("normalizeTask keeps a valid mode and ignores junk (older backends send none)", () => {
    expect(normalizeTask({ id: "a", status: "running", mode: "auto-edit" })?.mode).toBe("auto-edit");
    expect(normalizeTask({ id: "a", status: "running" })?.mode).toBeUndefined();
    expect(normalizeTask({ id: "a", status: "running", mode: "root" })?.mode).toBeUndefined();
  });
  it("keeps picture references", () => {
    const t = normalizeTask({ id: "a", status: "queued", images: [{ id: "x.png", name: "x", mime: "image/png", bytes: 4 }, { name: "no id" }] });
    expect(t?.images).toEqual([{ id: "x.png", name: "x", mime: "image/png", bytes: 4 }]);
  });
  it("task.update changes only that task's mode", () => {
    let s = reduceTasks(EMPTY_TASKS, { type: "list", tasks: [{ id: "a", status: "running", mode: "manual" }, { id: "b", status: "running", mode: "manual" }] });
    s = reduceTasks(s, { type: "update", task: { id: "a", status: "running", mode: "plan" } });
    expect(s.tasks.find((t) => t.id === "a")?.mode).toBe("plan");
    expect(s.tasks.find((t) => t.id === "b")?.mode).toBe("manual");
  });
  it("only queued or running tasks can change mode", () => {
    for (const s of ["queued", "running", "waiting-input"] as const) expect(canChangeMode(s)).toBe(true);
    for (const s of ["done", "failed", "cancelled"] as const) expect(canChangeMode(s)).toBe(false);
  });
  it("the confirmation error reads well", () => {
    expect(friendlyTaskError(new Error("allow-all needs confirmAllowAll: true"))).toMatch(/confirmation/);
  });
  it("side bar grouping is unaffected by modes", () => {
    const t = normalizeTask({ id: "a", status: "running", mode: "plan", title: "x" })!;
    expect(groupTasks([t]).map((g) => g.id)).toEqual(["running"]);
  });
});
