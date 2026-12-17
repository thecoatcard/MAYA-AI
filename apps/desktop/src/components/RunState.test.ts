import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TodoPanel } from "./TodoPanel.js";
import { emptyChecklist, reduceChecklist } from "../lib/todos.js";
import { WorkLog } from "./WorkLog.js";
import { StepRow } from "./StepRow.js";
import { reduceTurns, type Step, type Turn } from "../hooks/useTurns.js";
import { EMPTY_TASKS, reduceTasks, STATUS_LABEL, taskDisplayCounts, taskDisplayStatus, todoProgress, type Task } from "../lib/tasks.js";
import { groupTasks } from "../lib/sidebar/tasksList.js";

const tool: Step = { id: "step1", kind: "tool", tool: "bash", title: "Terminal", status: "running", startedAt: 200 };
const turn: Turn = { id: "turn1", startedAt: 100, done: false, steps: [tool] };
const t = (id: string, status: Task["status"], waitingForUser = false): Task => ({ id, title: id, status, todos: [], waitingForUser });

describe("run state presentation", () => {
  it("announces discrete working and input states without putting the elapsed timer in the live region", () => {
    const working = renderToStaticMarkup(createElement(WorkLog, { turn }));
    const waiting = renderToStaticMarkup(createElement(WorkLog, { turn, waiting: true }));
    expect(working).toContain('data-run-state="working"');
    expect(working).toContain('role="status" aria-live="polite">Working</span>');
    expect(waiting).toContain('data-run-state="needs-input"');
    expect(waiting).toContain('role="status" aria-live="polite">Needs input</span>');
    expect(waiting.split("</button>")[0]).not.toContain('class="spin"');
  });

  it.each(["turn.end", "chat.done"])("%s does not assert success for a turn or an unreported step", (event) => {
    const ended = reduceTurns({ [turn.id]: turn }, event, { turnId: turn.id, endedAt: 300 }, 300)[turn.id]!;
    const html = renderToStaticMarkup(createElement(WorkLog, { turn: ended, waiting: true }));
    expect(html).toContain('data-run-state="ended"');
    expect(html).toContain('role="status" aria-live="polite">Run ended</span>');
    expect(html).not.toContain("Needs input");
    expect(renderToStaticMarkup(createElement(StepRow, { step: ended.steps[0]! }))).toContain("Outcome not reported");
  });

  it("preserves explicit failed or done tool statuses; never exposes raw model thinking", () => {
    const ended = reduceTurns({ [turn.id]: { ...turn, steps: [
      { ...tool, status: "error" }, { ...tool, id: "done", status: "done" },
    ] } }, "chat.done", {}, 300)[turn.id]!;
    expect(ended.steps.map((s) => s.status)).toEqual(["error", "done"]);
    const raw = "fixture private model thought";
    const html = renderToStaticMarkup(createElement(StepRow, { step: { ...tool, kind: "thinking", status: "done", title: raw, detail: raw } }));
    expect(html).toContain("Model processing");
    expect(html).not.toContain(raw);
    expect(renderToStaticMarkup(createElement(StepRow, { step: { ...tool, detail: "fixture-visible tool output" } }))).toContain("fixture-visible tool output");
  });

  it("shows each background task in exactly one state and ignores stale inbox entries for terminal work", () => {
    const tasks = [
      t("queue", "queued"), t("work", "running"), t("approval", "running"),
      t("input", "waiting-input"), t("complete", "done", true), t("fail", "failed"), t("stop", "cancelled"),
    ];
    const pending = { approval: 1, complete: 2, fail: 1, stop: 1, absent: 3 };
    expect(taskDisplayCounts(tasks, pending)).toEqual({ queued: 1, running: 1, "waiting-input": 2, done: 1, failed: 1, cancelled: 1 });
    expect(taskDisplayStatus(tasks[4]!, 2)).toBe("done");
    expect(taskDisplayStatus(t("legacy", "running", true))).toBe("waiting-input");
    expect(groupTasks(tasks, pending).map((g) => g.items.map((x) => x.id))).toEqual([
      ["approval", "input"], ["work"], ["queue"], ["complete"], ["fail", "stop"],
    ]);
    expect(Object.values(STATUS_LABEL)).toEqual(["Queued", "Working", "Needs input", "Done", "Failed", "Stopped"]);
  });

  it("keeps live reported checklist ownership, stops only its run, and never completes untouched items", () => {
    const open = { content: "Open", status: "in_progress" };
    const queued = { content: "Queued", status: "pending" };
    const done = { content: "Checked", status: "completed" };
    let state = reduceChecklist(emptyChecklist(), "turn.start", { turnId: "one" });
    state = reduceChecklist(state, "todos", { turnId: "one", todos: [done, open, queued] });
    expect(state.activity).toBe("active");
    expect(renderToStaticMarkup(createElement(TodoPanel, { todos: state.todos, activity: state.activity, inPanel: true }))).toContain('class="spin"');
    state = reduceChecklist(state, "turn.start", { turnId: "another" });
    state = reduceChecklist(state, "chat.done", { turnId: "another", outcome: "completed" });
    expect(state.activity).toBe("active");
    state = reduceChecklist(state, "turn.end", { turnId: "one", outcome: "failed" });
    const html = renderToStaticMarkup(createElement(TodoPanel, { todos: state.todos, activity: state.activity, inPanel: true }));
    expect(html).toContain("Run failed");
    expect(html).toContain("1/3");
    expect(html).not.toContain('class="spin"');
    expect(state.todos).toEqual([done, open, queued]);
    expect(reduceChecklist(state, "todos", { turnId: "one", todos: [] })).toBe(state);
    expect(reduceChecklist(state, "turn.start", { turnId: "new" }).activity).toBe("failed");
  });

  it("reports actual terminal outcomes and leaves unknown steps unreported", () => {
    const cases = { failed: "Run failed", cancelled: "Run stopped", completed: "Reply finished", interrupted: "Run interrupted" };
    for (const [outcome, label] of Object.entries(cases)) {
      const s = reduceTurns({ t: { ...turn, id: "t" }, other: { ...turn, id: "other" } }, "chat.done", { turnId: "t", outcome });
      const html = renderToStaticMarkup(createElement(WorkLog, { turn: s.t! }));
      expect(html).toContain(label);
      expect(s.t!.steps[0]!.status).toBe("unreported");
      expect(s.other!.done).toBe(false);
      expect(reduceTurns(s, "step", { turnId: "t", id: tool.id, status: "running" })).toBe(s);
      expect(reduceTurns(s, "turn.start", { turnId: "t" })).toBe(s);
    }
    const interrupted = reduceTurns({ [turn.id]: turn }, "sidecar.disconnected", {})[turn.id]!;
    expect(interrupted.outcome).toBe("interrupted");
    expect(interrupted.steps[0]!.status).toBe("unreported");
  });

  it("keeps a failed background task terminal through stale summary and detail replies, but permits a newer run", () => {
    const failed = { ...t("t1", "failed"), startedAt: 100, finishedAt: 200, todos: [{ content: "Kept", status: "completed" }] };
    let state = reduceTasks(EMPTY_TASKS, { type: "update", task: failed });
    const stale = { ...t("t1", "running"), startedAt: 100 };
    state = reduceTasks(state, { type: "list", tasks: [stale] });
    state = reduceTasks(state, { type: "detail", id: "t1", task: stale });
    expect(state.tasks[0]).toMatchObject(failed);
    state = reduceTasks(state, { type: "update", task: { ...stale, startedAt: 300 } });
    expect(state.tasks[0]?.status).toBe("running");
  });

  it("does not treat unfinished or unknown checklist values as completed", () => {
    expect(todoProgress({ todos: ["completed", "incomplete", "not done", "pending"].map((status) => ({ content: status, status })) }))
      .toMatchObject({ done: 1, total: 4 });
  });
});
