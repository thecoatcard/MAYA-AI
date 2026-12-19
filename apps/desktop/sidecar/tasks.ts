import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "@coatcard/tools-fs";
import { webStepSummary } from "@coatcard/tools-web";
import { describeError, isPermissionMode, supportRequestId, normalizeTodos, type AgentSendOptions, type ApprovedBy, type ImagePart, type PermissionMode, type UserError } from "@coatcard/core";
import { atomicWriteFile, KeyedQueue } from "./fsutil.js";
import { readOfficeArtifactReceipt, type OfficeArtifactReceipt } from "./artifacts.js";
import { matchesOfficeOutput, requestedOfficeOutputs } from "./taskArtifacts.js";

export type TaskStatus = "queued" | "running" | "waiting-input" | "done" | "failed" | "cancelled";
export interface TaskTodo { content: string; status: "pending" | "in_progress" | "completed" }
export interface TaskStep { id: string; name: string; summary: string; status: "running" | "done" | "error" | "denied"; startedAt: string; ms?: number; error?: string; /** Why the call ran without a prompt (the task's own mode, a rule, or the user's click). */ approvedBy?: ApprovedBy }
/** A stored image attached to a task (bytes live under .coatcard/attachments/task-<id>/, never in tasks.json). */
export interface TaskImageRef { id: string; name: string; mime: string; bytes: number }
export interface Task {
  id: string;
  title: string;
  /** What the agent is asked to do ("Run this task: <prompt>"). */
  prompt: string;
  status: TaskStatus;
  /** This task's OWN permission mode (set at creation, changed only by tasks.setMode; global mode changes never touch it). Older tasks: manual. */
  mode: PermissionMode;
  /** Images attached at creation (references only). */
  images?: TaskImageRef[];
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  todos: TaskTodo[];
  result?: string;
  /** Required context was unavailable before inference. */
  preflight?: "images" | "mentions";
  officeOutput?: { verified: string[]; missing: string[] };
  /** Structured user-safe failure (set when status is failed). */
  error?: UserError;
  /** true exactly while status is "waiting-input" (kept for older UIs) */
  waitingForUser?: boolean;
  /** Tool-call log (capped) */
  steps: TaskStep[];
  /** Streamed assistant text (capped, keeps the tail) */
  output: string;
  /** Monotone text revision, including a reset/restore. Older records may omit it. */
  outputRevision?: number;
}
/** What task.update / tasks.list carry: the task without the bulky log. */
export type TaskSummary = Omit<Task, "steps" | "output"> & { stepCount: number; outputLength: number };

export interface TaskAgentLike { send(text: string, opts?: AgentSendOptions): Promise<string>; abort?(): void }
export interface TaskAgentHandlers {
  taskId: string;
  cwd: string;
  /** The task's mode when the agent is built (the host keeps a live controller for it; see setMode). */
  mode: PermissionMode;
  onTool(name: string, args: unknown, status: string): void;
  onToolStart(name: string, args: unknown, callId: string): void;
  onToolEnd(name: string, args: unknown, info: { ok: boolean; ms: number; error?: string; denied?: boolean; approvedBy?: ApprovedBy }, callId?: string): void;
  onText(text: string): void;
  onUsage(usage?: unknown, info?: { interrupted?: true }): void;
  onOfficeArtifact(receipt: OfficeArtifactReceipt): void;
  onDelta(d: { type: "text"; text: string } | { type: "thought"; text: string } | { type: "reset" }): void;
  onTodos(todos: TaskTodo[]): void;
}

export const MAX_RUNNING_TASKS = 3;
export const MAX_STORED_TASKS = 50;
export const TASK_LIMITS = { prompt: 20_000, title: 120, result: 8000, output: 20_000, steps: 100, summary: 160 };
const queue = new KeyedQueue();
const ORPHAN = "Interrupted: the app was closed while this task was running.";
const ACTIVE = new Set<TaskStatus>(["running", "waiting-input"]);
const STATUSES = new Set<TaskStatus>(["queued", "running", "waiting-input", "done", "failed", "cancelled"]);
const oneLine = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

export function summarizeStepArgs(args: unknown, tool?: string): string {
  if (!args || typeof args !== "object") return "";
  const web = tool ? webStepSummary(tool, args) : undefined;
  if (web) return redactSecrets(oneLine(web, TASK_LIMITS.summary));
  const s = Object.entries(args as Record<string, unknown>).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
  return redactSecrets(oneLine(s, TASK_LIMITS.summary));
}

const toSummary = (t: Task): TaskSummary => {
  const { steps, output, ...rest } = t;
  return structuredClone({ ...rest, stepCount: steps.length, outputLength: output.length });
};

type TaskRun = { agent?: TaskAgentLike; cancelled: boolean };

function taskFailure(error: unknown): UserError {
  const raw = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const retryDelay = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(value, 24 * 3_600_000) : undefined;
  const summary = raw.summary && typeof raw.summary === "object" ? raw.summary as Record<string, unknown> : {};
  // Let core classify the failure, but never retain its diagnostic detail or unknown provider text in a task.
  const mapped = describeError({
    name: typeof raw.name === "string" ? raw.name.slice(0, 80) : undefined,
    status: typeof raw.status === "number" ? raw.status : undefined,
    code: typeof raw.code === "string" ? raw.code.slice(0, 80) : undefined,
    message: raw.code === "DEADLINE_EXCEEDED" || raw.status === 504 ? "DEADLINE_EXCEEDED" :
      raw.code === "NETWORK_ERROR" ? "network" :
      typeof raw.status === "number" ? "" :
        redactSecrets(typeof raw.message === "string" ? raw.message : typeof error === "string" ? error : "").slice(0, 300),
    retryAfterMs: retryDelay(raw.retryAfterMs),
    summary: { cause: typeof summary.cause === "string" ? summary.cause.slice(0, 32) : undefined,
      retryAfterMs: retryDelay(summary.retryAfterMs) },
  });
  const { detail: _detail, ...friendly } = mapped;
  const requestId = friendly.kind === "cancelled" ? undefined : supportRequestId(raw.requestId);
  return {
    ...friendly,
    ...(friendly.kind === "unknown" && friendly.title === "Something went wrong" && {
      message: "The task could not finish.",
      hint: "Review what completed before deciding whether to run the task again.",
    }),
    ...(requestId ? { requestId } : {}),
  };
}

// Honor explicit plan-only and stepwise instructions without treating a request
// to plan and execute as an instruction to stop after planning.
function taskChecklistPolicy(prompt: string): "execute" | "pause" | "plan-only" {
  const clean = prompt.replace(/^\s*[\x60~]{3,}[^\r\n]*\r?\n[\s\S]*?^\s*[\x60~]{3,}\s*$/gm, "");
  if (/\b(?:wait for (?:me|my (?:approval|confirmation|go.ahead))|(?:pause|stop) after (?:the )?(?:each|first|next|step\b)|(?:ask|check) (?:me|with me) before (?:continuing|the next step))\b/i.test(clean)) return "pause";
  const planningOnly = /^(?:please )?(?:(?:only|just) (?:make|create|write|draft|show|give me)|(?:make|create|write|draft|show|give me))\s+(?:an? |the )?(?:\d+[- ]step )?(?:plan|outline|checklist)\b/i;
  if (planningOnly.test(clean.trim()) &&
      !/\b(?:(?:then|and)(?:\s+also)?\s+(?:start|execute|implement|apply|create|write|generate|produce|export|deliver|save)|work through|carry out|complete (?:each|all))\b/i.test(clean)) return "plan-only";
  return "execute";
}

function unfinishedChecklist(task: Task) {
  const completed = task.todos.filter(item => item.status === "completed").length;
  return completed < task.todos.length ? { completed, total: task.todos.length } : undefined;
}

function incompleteChecklistMessage(task: Task) {
  const progress = unfinishedChecklist(task);
  return progress
    ? "The task stopped with " + progress.completed + " of " + progress.total + " checklist items complete. The unfinished items are still in the checklist."
    : "The task stopped before its checklist could be verified.";
}

export class TaskManager {
  private tasks: Task[] = [];
  private live = new Map<string, TaskRun>();
  // A cancelled send can still be draining at the provider. Keep its slot until settlement.
  private admitted = new Set<TaskRun>();
  private cwd: string;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private o: {
    cwd: string;
    makeAgent(h: TaskAgentHandlers): TaskAgentLike;
    /** Expand `@` mentions / `/` commands in the prompt right before it is sent (the stored prompt stays as typed). */
    expandPrompt?(text: string, taskId: string): Promise<string | { text: string; images?: ImagePart[]; contextUnavailable?: boolean }>;
    /** Images stored for the task, loaded (base64 attached) right before the prompt is sent. */
    loadImages?(task: Task): Promise<ImagePart[]>;
    /** Mode for tasks created without an explicit one (the current global mode). */
    defaultMode?(): PermissionMode;
    /** A task's mode changed through setMode (live controllers follow). */
    onModeChange?(id: string, mode: PermissionMode): void;
    /** A task was deleted or trimmed (drop its stored attachments). */
    onRemoved?(task: Task): void;
    emit(task: TaskSummary): void;
    /** Streaming events keyed by taskId (task.step / task.output). */
    emitEvent?(event: "task.step" | "task.output", data: unknown): void;
    activity?(kind: "task", title: string, status: string): void;
    /** Called before a task's pending permission requests must be dropped (cancel / finish). */
    onSettled?(taskId: string): void;
    /** Binds a settled generation notice to the account present when the task started. */
    generationScope?(): (() => void) | undefined;
    max?: number;
  }) { this.cwd = o.cwd; }

  private file = (cwd = this.cwd) => join(cwd, ".coatcard", "tasks.json");
  private max = () => this.o.max ?? MAX_RUNNING_TASKS;

  /** Load tasks of a workspace; active tasks on disk are orphans and become 'failed'. Pending writes of the previous folder are flushed first. */
  async load(cwd: string): Promise<void> {
    await this.flush();
    this.cwd = cwd;
    this.tasks = [];
    try {
      const j = JSON.parse(await readFile(this.file(cwd), "utf8"));
      if (Array.isArray(j?.tasks)) this.tasks = j.tasks.filter(validTask).slice(0, MAX_STORED_TASKS).map(normalize);
    } catch { /* none */ }
    let changed = false;
    for (const t of this.tasks) {
      delete t.waitingForUser;
      if (ACTIVE.has(t.status)) { t.status = "failed"; t.finishedAt = new Date().toISOString(); t.result = t.result ?? ORPHAN; changed = true; }
      else if (t.status === "done" && unfinishedChecklist(t) && taskChecklistPolicy(t.prompt) !== "plan-only") {
        // Repair old false Done labels; preserve the original plan, tool log, and timestamps.
        t.status = "failed";
        t.result = incompleteChecklistMessage(t);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }

  list(): TaskSummary[] { return this.tasks.map(toSummary); }
  /** Full task including log (steps) and streamed output. */
  get(id: string): Task {
    const t = this.find(id);
    return structuredClone(t);
  }
  runningCount(): number {
    let count = this.admitted.size;
    for (const pending of this.live.values()) if (!this.admitted.has(pending)) count++;
    return count;
  }
  private find(id: string): Task {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error("unknown task id");
    return t;
  }

  /** Create a queued task (not started). */
  create(prompt: string, title?: string, mode?: PermissionMode): TaskSummary {
    const task = this.build(prompt, title, "queued", mode);
    this.add(task);
    return toSummary(task);
  }

  /** Start a queued (or finished: re-run) task. Throws when the concurrency cap is reached. */
  start(id: string): TaskSummary {
    const task = this.find(id);
    if (this.live.has(id) || ACTIVE.has(task.status)) throw new Error("task is already running");
    this.guardCap();
    if (task.status !== "queued") { // re-run: fresh log
      task.steps = []; task.output = ""; task.outputRevision = (task.outputRevision ?? 0) + 1; task.todos = []; delete task.result; delete task.preflight; delete task.officeOutput; delete task.error; delete task.finishedAt;
    }
    task.status = "running";
    task.startedAt = new Date().toISOString();
    this.launch(task);
    return toSummary(task);
  }

  /** Create and start in one go (legacy task.run). */
  run(text: string): TaskSummary {
    this.guardCap();
    const task = this.build(text, undefined, "running", undefined);
    task.startedAt = task.createdAt;
    this.add(task);
    this.launch(task);
    return toSummary(task);
  }

  /** Attach stored image references to a task (called right after create, before start). */
  setImages(id: string, images: TaskImageRef[]): TaskSummary {
    const task = this.find(id);
    task.images = images.slice(0, 4);
    this.changed(task);
    return toSummary(task);
  }

  /**
   * Change a queued or running task's mode. Applies live (the host's per-task controller follows via onModeChange).
   * Hosts must enforce the allow-all confirmation before calling.
   */
  setMode(id: string, mode: PermissionMode): TaskSummary {
    if (!isPermissionMode(mode)) throw new Error("unknown mode");
    const task = this.find(id);
    if (task.status !== "queued" && !this.live.has(id)) throw new Error("task is not queued or running");
    if (task.mode !== mode) { task.mode = mode; this.changed(task); this.o.activity?.("task", `Task mode: ${task.title.slice(0, 40)} -> ${mode}`, "mode"); }
    this.o.onModeChange?.(id, mode);
    return toSummary(task);
  }

  /** The agent itself changed the task's mode (plan approved): record it, do not echo back to the controller. */
  noteMode(id: string, mode: PermissionMode): void {
    const task = this.tasks.find((t) => t.id === id);
    if (task && task.mode !== mode) { task.mode = mode; this.changed(task); }
  }

  rename(id: string, title: string): TaskSummary {
    const task = this.find(id);
    const t = oneLine(title, TASK_LIMITS.title);
    if (!t) throw new Error("title is empty");
    task.title = t;
    this.changed(task);
    return toSummary(task);
  }

  /** Remove a task; a running one is cancelled first. */
  delete(id: string): void {
    const task = this.find(id);
    if (this.live.has(id)) this.cancel(id);
    this.tasks = this.tasks.filter((t) => t !== task);
    this.o.onRemoved?.(task);
    this.persistSoon();
    this.o.activity?.("task", `Task deleted: ${task.title}`, "deleted");
  }

  private guardCap() {
    if (this.runningCount() >= this.max()) throw new Error(`Too many tasks running or stopping (max ${this.max()}). Wait for a slot to become available.`);
  }
  private build(prompt: string, title: string | undefined, status: TaskStatus, mode?: PermissionMode): Task {
    const p = prompt.trim();
    if (!p) throw new Error("prompt is empty");
    return {
      id: randomUUID(), title: oneLine(title?.trim() || p, title ? TASK_LIMITS.title : 60), prompt: p.slice(0, TASK_LIMITS.prompt), status, mode: mode && isPermissionMode(mode) ? mode : this.o.defaultMode?.() ?? "manual",
      createdAt: new Date().toISOString(), todos: [], steps: [], output: "", outputRevision: 0,
    };
  }
  private add(task: Task) {
    this.tasks.unshift(task);
    this.trim();
    this.changed(task);
  }

  private launch(task: Task) {
    const state: TaskRun = { cancelled: false };
    this.live.set(task.id, state);
    const current = () => this.live.get(task.id) === state && !state.cancelled;
    const notifyGeneration = this.o.generationScope?.();
    let hasModelReply = false;
    this.changed(task);
    this.o.activity?.("task", `Task started: ${task.title}`, "running");
    const cwd = this.cwd;
    let confirmedOutput = task.output;
    const policy = taskChecklistPolicy(task.prompt);
    const expectedOffice = policy === "plan-only" ? [] : requestedOfficeOutputs(task.prompt);
    const officeReceipts = new Map<string, OfficeArtifactReceipt>();
    const stepOf = (callId: string) => task.steps.find((s) => s.id === callId);
    (async () => {
      try {
        if (!current()) return;
        state.agent = this.o.makeAgent({
          taskId: task.id, cwd, mode: task.mode,
          onTool: (name, _args, status) => { if (current()) this.o.activity?.("task", `${task.title.slice(0, 30)}: ${name}`, status); },
          onToolStart: (name, args, callId) => {
            if (!current()) return;
            // Agent got an accepted reply before dispatching a tool. Usage alone is not that boundary.
            confirmedOutput = task.output;
            const step: TaskStep = { id: callId, name, summary: summarizeStepArgs(args, name), status: "running", startedAt: new Date().toISOString() };
            task.steps.push(step);
            if (task.steps.length > TASK_LIMITS.steps) task.steps.splice(0, task.steps.length - TASK_LIMITS.steps);
            this.o.emitEvent?.("task.step", { taskId: task.id, step: { ...step } });
            this.persistSoon();
          },
          onToolEnd: (name, args, info, callId) => {
            if (!current()) return;
            let step = callId ? stepOf(callId) : undefined;
            if (!step) { // agent did not report a start
              step = { id: callId ?? randomUUID(), name, summary: summarizeStepArgs(args, name), status: "running", startedAt: new Date().toISOString() };
              task.steps.push(step);
            }
            step.status = info.denied ? "denied" : info.ok ? "done" : "error";
            step.ms = info.ms;
            if (info.approvedBy) step.approvedBy = info.approvedBy;
            if (info.error) step.error = redactSecrets(info.error).slice(0, 300);
            this.o.emitEvent?.("task.step", { taskId: task.id, step: { ...step } });
            this.persistSoon();
          },
          onText: (text) => {
            if (!current()) return;
            this.appendOutput(task, state, text);
            confirmedOutput = task.output;
          },
          onUsage: (_usage, info) => { if (!info?.interrupted && this.admitted.has(state)) hasModelReply = true; },
          onOfficeArtifact: (receipt) => {
            if (current() && this.admitted.has(state) && expectedOffice.some(expectation => matchesOfficeOutput(expectation, receipt.path))) {
              officeReceipts.set(receipt.path, receipt);
            }
          },
          onDelta: (d) => {
            if (!current()) return;
            if (d.type === "text") this.appendOutput(task, state, d.text);
            else if (d.type === "reset" && task.output !== confirmedOutput) {
              task.output = confirmedOutput;
              this.reportOutput(task, confirmedOutput, true);
            }
          },
          onTodos: (todos) => {
            if (!current()) return;
            task.todos = normalizeTodos(todos);
            this.changed(task);
          },
        });
        let images: ImagePart[] = [];
        if (task.images?.length) {
          try { images = await this.o.loadImages?.(task) ?? []; } catch { /* unavailable context is handled below */ }
          if (!current()) return;
          if (!task.images.every(ref => images.some(image => image.ref === ref.id && Boolean(image.data)))) {
            return this.blockForContext(task, state, "images");
          }
        }
        let text = task.prompt;
        if (this.o.expandPrompt && /(^|[\s([{,;=])@|^\s*\//.test(task.prompt)) { // plain prompts skip the async hop
          const ex = await this.o.expandPrompt(task.prompt, task.id);
          if (!current()) return;
          if (typeof ex === "string") text = ex;
          else {
            if (ex.contextUnavailable) return this.blockForContext(task, state, "mentions");
            text = ex.text;
            images.push(...(ex.images ?? []));
          }
        }
        if (!current()) return;
        this.admitted.add(state);
        let out: string;
        let paused = false;
        try {
          const options: AgentSendOptions = {
            ...(images.length ? { images } : {}),
            ...(policy === "execute" ? {
              finishChecklist: "new", onChecklistPaused: () => { paused = true; },
            } : {}),
          };
          out = await state.agent.send(text, Object.keys(options).length ? options : undefined);
        } finally {
          this.admitted.delete(state);
          if (hasModelReply) notifyGeneration?.();
        }
        if (!current()) return;
        if (expectedOffice.length) {
          const candidates = await Promise.all([...officeReceipts.values()].map(async receipt => {
            const latest = await readOfficeArtifactReceipt(cwd, receipt.path);
            return latest?.fingerprint === receipt.fingerprint ? receipt.path : undefined;
          }));
          if (!current()) return;
          const verified = candidates.filter((path): path is string => path !== undefined);
          const missing = expectedOffice.filter(expectation => !verified.some(path => matchesOfficeOutput(expectation, path)))
            .map(expectation => expectation.path ?? expectation.extension.toUpperCase());
          task.officeOutput = { verified: verified.map(path => redactSecrets(path)), missing: missing.map(path => redactSecrets(path)) };
          if (missing.length) {
            task.result = "The task ended without verifying all requested files. " +
              (unfinishedChecklist(task) ? incompleteChecklistMessage(task) : "Review the recorded work and files before deciding what to do next.") +
              " Nothing was restarted.";
            return this.finish(task, state, "failed");
          }
        }
        if (paused || (policy !== "plan-only" && unfinishedChecklist(task))) {
          task.result = incompleteChecklistMessage(task);
          return this.finish(task, state, "failed");
        }
        task.result = redactSecrets(out || "(no output)").slice(0, TASK_LIMITS.result);
        this.finish(task, state, "done");
      } catch (e) {
        if (!current()) return;
        const failure = taskFailure(e);
        try { console.error(`[coatcard] task ${task.id}: ${failure.kind}`); } catch { /* ignore */ }
        task.error = failure;
        task.result = [failure.title, failure.message, failure.hint].filter(Boolean).join(" - ").slice(0, 600);
        this.finish(task, state, "failed");
      }
    })();
  }

  private blockForContext(task: Task, state: TaskRun, issue: NonNullable<Task["preflight"]>) {
    task.preflight = issue;
    task.result = issue === "images"
      ? "An attached image is missing or unreadable. Restore the original attachment and run again, or create a new task without it or with a replacement. No model request was sent."
      : "The task’s referenced context could not be loaded in full. Restore it and run again, or create a new task with the affected reference removed or replaced. No model request was sent.";
    this.finish(task, state, "failed");
  }

  private appendOutput(task: Task, state: TaskRun, text: string) {
    if (this.live.get(task.id) !== state || state.cancelled || !text) return;
    const t = redactSecrets(text);
    task.output = (task.output + t).slice(-TASK_LIMITS.output);
    this.reportOutput(task, t);
  }

  private reportOutput(task: Task, text: string, replace = false) {
    const revision = task.outputRevision = (task.outputRevision ?? 0) + 1;
    this.o.emitEvent?.("task.output", { taskId: task.id, text, revision, ...(replace ? { replace: true } : {}) });
    if (replace) void this.persist();
    else this.persistSoon();
  }

  /** Flag a running task as waiting for (or no longer waiting for) input (approval, question, plan review). */
  setWaiting(id: string, waiting: boolean): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task || !this.live.has(id)) return;
    const next: TaskStatus = waiting ? "waiting-input" : "running";
    if (task.status === next) return;
    task.status = next;
    if (waiting) task.waitingForUser = true; else delete task.waitingForUser;
    this.changed(task);
  }

  /** Cancel a running/waiting task (aborts its agent), or a queued one. */
  cancel(id: string): TaskSummary {
    const task = this.find(id);
    const st = this.live.get(id);
    if (!st) {
      if (task.status !== "queued") throw new Error("task is not running");
      task.status = "cancelled";
      task.finishedAt = new Date().toISOString();
      this.changed(task);
      return toSummary(task);
    }
    st.cancelled = true;
    this.finish(task, st, "cancelled"); // UI settles immediately; admitted work releases capacity on promise settlement.
    try { st.agent?.abort?.(); } catch { /* ignore */ }
    return toSummary(task);
  }

  abortAll(): void {
    for (const id of [...this.live.keys()]) { try { this.cancel(id); } catch { /* ignore */ } }
  }

  private finish(task: Task, state: TaskRun, status: TaskStatus) {
    if (this.live.get(task.id) !== state) return; // settled, deleted, or replaced by a later run
    this.live.delete(task.id);
    task.status = status;
    delete task.waitingForUser;
    task.finishedAt = new Date().toISOString();
    for (const s of task.steps) if (s.status === "running") s.status = status === "cancelled" ? "denied" : "error";
    this.o.onSettled?.(task.id);
    this.changed(task);
    this.o.activity?.("task", `Task ${status}: ${task.title}`, status);
  }

  private trim() {
    if (this.tasks.length <= MAX_STORED_TASKS) return;
    // Drop the oldest finished tasks first; never an active one.
    for (let i = this.tasks.length - 1; i >= 0 && this.tasks.length > MAX_STORED_TASKS; i--) if (!ACTIVE.has(this.tasks[i].status) && this.tasks[i].status !== "queued") this.o.onRemoved?.(this.tasks.splice(i, 1)[0]);
  }

  private changed(task: Task) {
    this.o.emit(toSummary(task));
    void this.persist();
  }

  /** Debounced persistence for high-frequency updates (steps, output). */
  private persistSoon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.persist(); }, 1000);
    this.timer.unref?.();
  }
  /** Write now (e.g. before switching workspace / shutdown). */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; await this.persist(); }
  }

  private persist(): Promise<void> {
    const file = this.file();
    const data = JSON.stringify({ tasks: this.tasks }, null, 1);
    return queue.run(file, () => atomicWriteFile(file, data)).catch(() => {});
  }
}

function validTask(t: any): t is Task {
  return t && typeof t.id === "string" && typeof t.title === "string" && STATUSES.has(t.status)
    && (typeof t.startedAt === "string" || typeof t.createdAt === "string") && Array.isArray(t.todos);
}
/** Fill fields older versions did not store. */
function normalize(t: Task): Task {
  t.createdAt ??= t.startedAt ?? new Date().toISOString();
  t.prompt = typeof t.prompt === "string" ? t.prompt : t.title;
  // Migration: tasks from older versions have no mode (manual). allow-all is never restored from disk.
  t.mode = isPermissionMode(t.mode) && t.mode !== "allow-all" ? t.mode : "manual";
  if (!Array.isArray(t.images)) delete t.images;
  t.todos = normalizeTodos(t.todos);
  t.steps = Array.isArray(t.steps) ? t.steps.slice(-TASK_LIMITS.steps) : [];
  t.output = typeof t.output === "string" ? t.output.slice(-TASK_LIMITS.output) : "";
  if (!Number.isSafeInteger(t.outputRevision) || t.outputRevision! < 0) t.outputRevision = 0;
  return t;
}
