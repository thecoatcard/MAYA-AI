import { isDone as isTodoDone } from "./todos.js";
import { toUiError, type UiError } from "./errors.js";
import type { Todo, ImageRef } from "./types.js";
import { isMode, type Mode } from "./modes.js";
import { appendChild, findSpawnParent, type ChildStep } from "./extensions.js";

/** Background tasks (tasks.* RPC). Pure helpers + reducer, unit tested. */
export type TaskStatus = "queued" | "running" | "waiting-input" | "done" | "failed" | "cancelled";
export type StepStatus = "running" | "done" | "error" | "denied";
export interface TaskStep { id: string; name: string; summary?: string; status: StepStatus; startedAt?: number; ms?: number; error?: string; /** steps of a custom agent started by this spawn_agent step (live only, from agent.step events) */ children?: ChildStep[] }
export interface Task {
  id: string; title: string; prompt?: string; status: TaskStatus;
  createdAt?: number; startedAt?: number; finishedAt?: number;
  todos: Todo[]; result?: string; preflight?: "images" | "mentions"; error?: UiError; waitingForUser?: boolean; stepCount?: number; outputLength?: number;
  outputRevision?: number;
  officeOutput?: { verified: string[]; missing: string[] };
  /** This task's own permission mode (older backends do not send it). */
  mode?: Mode;
  /** Pictures sent with the prompt (references; fetch with attachments.get). */
  images?: ImageRef[];
}
export interface TaskDetail { files?: import('./types.js').ChatMsg['files']; steps: TaskStep[]; output: string; loaded: boolean; outputRevision?: number; outputReplaced?: boolean }
export interface TasksState { tasks: Task[]; detail: Record<string, TaskDetail>; loaded: boolean; available: boolean; listFailed?: boolean }
export const EMPTY_TASKS: TasksState = { tasks: [], detail: {}, loaded: false, available: true };

export const MAX_OUTPUT = 20_000;
export const MAX_STEPS = 100;
export const MAX_RUNNING = 3;

const STATUSES: TaskStatus[] = ["queued", "running", "waiting-input", "done", "failed", "cancelled"];
const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") { const t = Date.parse(v); if (!Number.isNaN(t)) return t; }
  return undefined;
};

export function normalizeTask(d: any): Task | null {
  const id = typeof d?.id === "string" && d.id ? d.id : "";
  if (!id) return null;
  const status: TaskStatus = STATUSES.includes(d.status) ? d.status : "queued";
  const error = status === "failed" && typeof d.error?.title === "string" && typeof d.error?.message === "string"
    ? toUiError({ error: { ...d.error, detail: undefined,
      ...(d.error.kind === "unknown" && d.error.title === "Something went wrong" && { message: "The task could not finish." }),
    } }) : undefined;
  return {
    id, status, title: String(d.title ?? d.prompt ?? id).slice(0, 200), prompt: typeof d.prompt === "string" ? d.prompt : undefined,
    createdAt: num(d.createdAt), startedAt: num(d.startedAt), finishedAt: num(d.finishedAt),
    todos: Array.isArray(d.todos) ? d.todos.filter((t: any) => t && typeof t.content === "string").map((t: any) => ({ content: t.content, status: String(t.status ?? "pending") })) : [],
    result: typeof d.result === "string" ? d.result : undefined,
    preflight: status === "failed" && (d.preflight === "images" || d.preflight === "mentions") ? d.preflight : undefined,
    error,
    officeOutput: d.officeOutput && Array.isArray(d.officeOutput.verified) && Array.isArray(d.officeOutput.missing) ? {
      verified: d.officeOutput.verified.filter((v: unknown) => typeof v === "string" && v.length <= 1024),
      missing: d.officeOutput.missing.filter((v: unknown) => typeof v === "string" && v.length <= 1024),
    } : undefined,
    waitingForUser: d.waitingForUser === true || status === "waiting-input",
    stepCount: typeof d.stepCount === "number" ? d.stepCount : Array.isArray(d.steps) ? d.steps.length : undefined,
    outputLength: typeof d.outputLength === "number" ? d.outputLength : typeof d.output === "string" ? d.output.length : undefined,
    outputRevision: outputRevision(d.outputRevision),
    mode: isMode(d.mode) ? d.mode : undefined,
    images: Array.isArray(d.images) ? d.images.flatMap((x: any) => (x && typeof x.id === "string" ? [{ id: x.id, name: String(x.name ?? "image"), mime: String(x.mime ?? "image/png"), bytes: Number(x.bytes) || 0 }] : [])) : undefined,
  };
}

export function normalizeStep(d: any): TaskStep | null {
  const id = typeof d?.id === "string" && d.id ? d.id : "";
  if (!id) return null;
  const st: StepStatus = d.status === "done" || d.status === "error" || d.status === "denied" ? d.status : "running";
  return { id, name: String(d.name ?? d.tool ?? "step"), summary: typeof d.summary === "string" ? d.summary : undefined, status: st, startedAt: num(d.startedAt), ms: typeof d.ms === "number" ? d.ms : undefined, error: typeof d.error === "string" ? d.error : undefined };
}

export const clipOutput = (s: string) => {
  if (s.length <= MAX_OUTPUT) return s;
  const cut = s.slice(s.length - MAX_OUTPUT);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
};

export type TasksAction =
  | { type: "list"; tasks: unknown }
  | { type: "unavailable" }
  | { type: "update"; task: unknown }
  | { type: "detail"; id: string; task: any }
  | { type: "step"; taskId: string; step: unknown }
  | { type: "output"; taskId: string; text: string; replace?: boolean; revision?: unknown }
  | { type: "agentStep"; taskId: string; step: unknown }
  | { type: "remove"; id: string };

export const isActive = (s: TaskStatus) => s === "running" || s === "waiting-input";
export const isFinished = (s: TaskStatus) => s === "done" || s === "failed" || s === "cancelled";
/** Project a pending input request onto active work; terminal events keep their actual result. */
export function taskDisplayStatus(t: Pick<Task, "status" | "waitingForUser">, pending = 0): TaskStatus {
  return isActive(t.status) && (t.waitingForUser || pending > 0) ? "waiting-input" : t.status;
}

export function taskDisplayCounts(tasks: readonly Task[], pending: Readonly<Record<string, number>>) {
  const counts: Record<TaskStatus, number> = { queued: 0, running: 0, "waiting-input": 0, done: 0, failed: 0, cancelled: 0 };
  for (const task of tasks) counts[taskDisplayStatus(task, pending[task.id])]++;
  return counts;
}
export const canStart = (s: TaskStatus) => s === "queued" || isFinished(s);
export const canCancel = (s: TaskStatus) => s === "queued" || isActive(s);
/** The backend lets a task's mode change while it is queued or running (not once it finished). */
export const canChangeMode = (s: TaskStatus) => s === "queued" || isActive(s);

/** Running/waiting first, then queued, then finished; newest first inside each group. */
export function sortTasks(list: Task[]): Task[] {
  const rank = (t: Task) => (isActive(t.status) ? 0 : t.status === "queued" ? 1 : 2);
  const at = (t: Task) => t.startedAt ?? t.createdAt ?? 0;
  return [...list].sort((a, b) => rank(a) - rank(b) || at(b) - at(a));
}

const upsert = (list: Task[], t: Task): Task[] => {
  const i = list.findIndex((x) => x.id === t.id);
  if (i < 0) return [t, ...list];
  return list.map((x, k) => (k === i ? { ...x, ...t, prompt: t.prompt ?? x.prompt } : x));
};

/** A late list or detail receipt cannot restart a finished task without a newer run timestamp. */
const staleTaskRun = (previous: Task | undefined, incoming: Task) => {
  if (!previous) return false;
  if (previous.startedAt !== undefined && incoming.startedAt !== undefined && incoming.startedAt < previous.startedAt) return true;
  return isFinished(previous.status) && incoming.status !== previous.status &&
    (incoming.startedAt === undefined || previous.startedAt === undefined || incoming.startedAt <= previous.startedAt);
};

const outputRevision = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function reduceTasks(s: TasksState, a: TasksAction): TasksState {
  switch (a.type) {
    case "list": {
      if (!Array.isArray(a.tasks)) return { ...s, loaded: true, listFailed: true };
      const current = new Map(s.tasks.map((task) => [task.id, task]));
      const tasks = (a.tasks as unknown[]).map(normalizeTask).filter((t): t is Task => !!t)
        .map((task) => staleTaskRun(current.get(task.id), task) ? current.get(task.id)! : task);
      return { ...s, tasks, loaded: true, available: true, listFailed: false };
    }
    case "unavailable": return { ...s, loaded: true, available: false, listFailed: false };
    case "update": {
      const t = normalizeTask(a.task);
      if (!t) return s;
      const prev = s.tasks.find((x) => x.id === t.id);
      if (staleTaskRun(prev, t)) return s;
      // A re-run resets the log: drop the stale detail so the new run starts clean.
      const reran = !!prev && isFinished(prev.status) && t.status === "running" && t.startedAt !== prev.startedAt;
      const detail = reran ? { ...s.detail, [t.id]: { steps: [], output: "", loaded: true, outputRevision: t.outputRevision } } : s.detail;
      return { ...s, tasks: upsert(s.tasks, t), detail };
    }
    case "detail": {
      const t = normalizeTask(a.task);
      if (!t || t.id !== a.id || staleTaskRun(s.tasks.find((task) => task.id === a.id), t)) return s;
      const steps = (Array.isArray(a.task?.steps) ? a.task.steps : []).map(normalizeStep).filter((x: TaskStep | null): x is TaskStep => !!x).slice(-MAX_STEPS);
      const current = s.detail[a.id];
      const revision = outputRevision(a.task?.outputRevision);
      const keepLive = current?.outputRevision !== undefined && (current.loaded || current.outputReplaced) &&
        (revision === undefined || current.outputRevision > revision);
      const output = keepLive ? current.output : clipOutput(typeof a.task?.output === "string" ? a.task.output : "");
      return { ...s, tasks: upsert(s.tasks, t), detail: { ...s.detail, [a.id]: {
        ...(Array.isArray(a.task.files)?{files:a.task.files}:{}), steps, output, loaded: true, outputRevision: keepLive ? current.outputRevision : revision,
      } } };
    }
    case "step": {
      const st = normalizeStep(a.step);
      if (!st) return s;
      const d = s.detail[a.taskId] ?? { steps: [], output: "", loaded: false };
      const i = d.steps.findIndex((x) => x.id === st.id);
      const steps = i < 0 ? [...d.steps, st].slice(-MAX_STEPS) : d.steps.map((x, k) => (k === i ? { ...x, ...st } : x));
      return { ...s, detail: { ...s.detail, [a.taskId]: { ...d, steps } } };
    }
    case "agentStep": {
      const d = s.detail[a.taskId];
      if (!d) return s;
      const pi = findSpawnParent(d.steps);
      if (pi < 0) return s;
      const kids = appendChild(d.steps[pi]!.children, a.step);
      if (!kids) return s;
      return { ...s, detail: { ...s.detail, [a.taskId]: { ...d, steps: d.steps.map((x, k) => (k === pi ? { ...x, children: kids } : x)) } } };
    }
    case "output": {
      if (!a.text && !a.replace) return s;
      const d = s.detail[a.taskId] ?? { steps: [], output: "", loaded: false };
      const revision = outputRevision(a.revision);
      if (revision !== undefined && d.outputRevision !== undefined && revision <= d.outputRevision) return s;
      return { ...s, detail: { ...s.detail, [a.taskId]: { ...d,
        output: clipOutput(a.replace ? a.text : d.output + a.text), outputRevision: revision ?? d.outputRevision,
        outputReplaced: a.replace || d.outputReplaced,
      } } };
    }
    case "remove": {
      const { [a.id]: _gone, ...detail } = s.detail;
      return { ...s, tasks: s.tasks.filter((t) => t.id !== a.id), detail };
    }
  }
}

export const todoProgress = (t: Pick<Task, "todos">) => {
  const total = t.todos.length;
  const done = t.todos.filter((x) => isTodoDone(x.status)).length;
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
};

/** Elapsed ms: running tasks tick against `now`; finished ones use finishedAt. */
export function elapsedMs(t: Pick<Task, "status" | "startedAt" | "finishedAt">, now = Date.now()): number | undefined {
  if (t.startedAt === undefined) return undefined;
  const end = isFinished(t.status) ? t.finishedAt ?? t.startedAt : now;
  return Math.max(0, end - t.startedAt);
}

export const STATUS_LABEL: Record<TaskStatus, string> = { queued: "Queued", running: "Working", "waiting-input": "Needs input", done: "Done", failed: "Failed", cancelled: "Stopped" };
export const STATUS_TONE: Record<TaskStatus, "dim" | "accent" | "warn" | "ok" | "bad"> = { queued: "dim", running: "accent", "waiting-input": "warn", done: "ok", failed: "bad", cancelled: "dim" };

/** Turn a backend error into a sentence a person can act on. */
export function friendlyTaskError(e: unknown): string {
  const m = String((e as any)?.message ?? e ?? "");
  if (/too many tasks/i.test(m)) return `You already have ${MAX_RUNNING} tasks running. Wait for one to finish or cancel one, then try again.`;
  if (/already running/i.test(m)) return "This task is already running.";
  if (/not running/i.test(m)) return "This task is not running any more.";
  if (/unknown method|not available|unsupported/i.test(m)) return "Tasks are not available in this backend version yet.";
  if (/confirm/i.test(m) && /allow-all|allow all/i.test(m)) return "Allow all needs your confirmation first.";
  if (/while a task is running|cannot .* while/i.test(m)) return m;
  if (/no such task|not found|unknown task/i.test(m)) return "That task no longer exists.";
  return m ? `Something went wrong: ${m}` : "Something went wrong. Please try again.";
}

export const runningCount = (list: Task[]) => list.filter((t) => isActive(t.status)).length;
export const needsInputCount = (list: Task[]) => list.filter((t) => t.status === "waiting-input" || t.waitingForUser).length;

export function modeBlurb(mode: string): { label: string; text: string; auto: boolean } {
  switch (mode) {
    case "auto-edit": return { label: "Auto-edit", text: "Edits are approved automatically. Commands and external actions can still ask.", auto: true };
    case "allow-all": return { label: "Allow all", text: "Eligible external and destructive actions are auto-approved. Mandatory reviews still apply.", auto: true };
    case "plan": return { label: "Plan", text: "Tasks are read-only until you approve a plan. The plan appears here.", auto: false };
    default: return { label: "Manual", text: "Approvals appear here, inside the task that needs them.", auto: false };
  }
}
