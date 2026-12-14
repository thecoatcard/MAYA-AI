import { isActive, isFinished, taskDisplayStatus, type Task } from "../tasks.js";

/** Tasks side bar: filter chips, ordering (needs-input first) and status groups. Pure. */
export type TaskFilter = "all" | "running" | "needs" | "done" | "failed";
export const TASK_FILTERS: { id: TaskFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "running", label: "Working" }, { id: "needs", label: "Needs input" }, { id: "done", label: "Done" }, { id: "failed", label: "Failed or stopped" },
];
/** Pending approvals / questions per task id (from the task inbox). */
export type PendingMap = Readonly<Record<string, number>>;

export const needsInput = (t: Pick<Task, "id" | "status" | "waitingForUser">, pending: PendingMap = {}) => taskDisplayStatus(t, pending[t.id]) === "waiting-input";
export const isFailed = (t: Pick<Task, "status">) => t.status === "failed" || t.status === "cancelled";

export function matchesFilter(t: Task, f: TaskFilter, pending: PendingMap = {}): boolean {
  switch (f) {
    case "all": return true;
    case "needs": return needsInput(t, pending);
    case "running": return t.status === "running" && !needsInput(t, pending);
    case "done": return t.status === "done";
    case "failed": return isFailed(t);
  }
}

export function taskCounts(tasks: readonly Task[], pending: PendingMap = {}): Record<TaskFilter, number> {
  const c: Record<TaskFilter, number> = { all: tasks.length, running: 0, needs: 0, done: 0, failed: 0 };
  for (const t of tasks) for (const f of ["running", "needs", "done", "failed"] as const) if (matchesFilter(t, f, pending)) c[f]++;
  return c;
}

const recency = (t: Task) => t.finishedAt ?? t.startedAt ?? t.createdAt ?? 0;
const rank = (t: Task, pending: PendingMap) => (needsInput(t, pending) ? 0 : isActive(t.status) ? 1 : t.status === "queued" ? 2 : 3);

/** Needs input first, then running, queued, finished; newest first inside each rank. Stable, does not mutate. */
export function sortSideTasks(tasks: readonly Task[], pending: PendingMap = {}): Task[] {
  return [...tasks].sort((a, b) => rank(a, pending) - rank(b, pending) || recency(b) - recency(a) || a.title.localeCompare(b.title));
}

export type TaskGroupId = "needs" | "running" | "queued" | "done" | "failed";
export const TASK_GROUP_LABEL: Record<TaskGroupId, string> = { needs: "Needs input", running: "Working", queued: "Queued", done: "Done", failed: "Failed and stopped" };
export function groupTasks(tasks: readonly Task[], pending: PendingMap = {}): { id: TaskGroupId; label: string; items: Task[] }[] {
  const g: Record<TaskGroupId, Task[]> = { needs: [], running: [], queued: [], done: [], failed: [] };
  for (const t of sortSideTasks(tasks, pending)) {
    const id: TaskGroupId = needsInput(t, pending) ? "needs" : t.status === "running" ? "running" : t.status === "queued" ? "queued" : t.status === "done" ? "done" : isFinished(t.status) ? "failed" : "queued";
    g[id].push(t);
  }
  return (Object.keys(g) as TaskGroupId[]).filter((id) => g[id].length).map((id) => ({ id, label: TASK_GROUP_LABEL[id], items: g[id] }));
}
