import { appendChild, findSpawnParent, type ChildStep } from "../lib/extensions.js";

type Usage = Partial<Record<"inputTokens" | "outputTokens" | "thoughtTokens" | "cachedTokens", number>>;

/** Pure reducer folding `turn.start` / `step` / `turn.end` events into per-turn work logs. */
export type TurnOutcome = "completed" | "failed" | "cancelled" | "interrupted" | "connection-required";
export const readOutcome = (value: unknown): TurnOutcome | undefined =>
  value === "completed" || value === "failed" || value === "cancelled" || value === "interrupted" || value === "connection-required" ? value : undefined;

export type StepStatus = "running" | "done" | "error" | "denied" | "unreported";
export interface Step {
  id: string; kind: "thinking" | "tool"; tool?: string; title: string; detail?: string;
  status: StepStatus; startedAt: number; endedAt?: number;
  /** Why the tool ran without a prompt (absent for plain read tools). */
  approvedBy?: ApprovedBy;
  /** Steps taken by a custom agent started by this spawn_agent step (from agent.step events). */
  children?: ChildStep[];
}
export type ApprovedBy = "mode:auto-edit" | "mode:allow-all" | "rule" | "user";
const APPROVED = ["mode:auto-edit", "mode:allow-all", "rule", "user"];
export type OutputTokenSource = "reported" | "estimated" | "mixed" | "unknown";
export interface TurnStats { steps: number; turns: number; outputTokens: number; tokensPerSec: number; outputTokenSource?: OutputTokenSource; interruptedUsage?: Usage; observedInputTokens?: number; observedThoughtTokens?: number }
export interface Turn {
  files?: { id:string; path:string; size:number; sha256:string }[];
  progress?: { phase: string; message: string };
  messages?: { sender: string; subject: string; date: string; preview: string }[];
  timings?: Record<string, number>;
  id: string; startedAt: number; endedAt?: number; done: boolean; voice?: boolean; outcome?: TurnOutcome;
  steps: Step[]; stats?: TurnStats;
}
export type TurnsState = Record<string, Turn>;

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const readInterruptedUsage = (value: unknown): Usage | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const known: Usage = {};
  for (const field of ["inputTokens", "outputTokens", "thoughtTokens", "cachedTokens"] as const) {
    const count = raw[field];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) known[field] = count;
  }
  return Object.keys(known).length ? known : undefined;
};
const STATUSES = ["running", "done", "error", "denied", "unreported"];
export const isVoiceTurn = (id: string) => id === "voice" || id.startsWith("voice:");

export function reduceTurns(state: TurnsState, ev: string, d: any, now = Date.now()): TurnsState {
  if (ev === "sidecar.disconnected") {
    let changed = false;
    const next: TurnsState = {};
    for (const [id, turn] of Object.entries(state)) {
      const unfinished = !turn.done || turn.steps.some((step) => step.status === "running");
      if (!unfinished) { next[id] = turn; continue; }
      changed = true;
      next[id] = {
        ...turn, done: true, outcome: turn.outcome ?? "interrupted", endedAt: turn.endedAt ?? now,
        steps: turn.steps.map((step) => step.status === "running"
          ? { ...step, status: "unreported", endedAt: step.endedAt ?? now, detail: "Interrupted; outcome unknown." } : step),
      };
    }
    return changed ? next : state;
  }
  if (ev === "chat.done") {
    if (d?.command) return state;
    const ownedId = typeof d?.turnId === "string" ? d.turnId : undefined;
    const outcome = readOutcome(d?.outcome);
    let changed = false;
    const next: TurnsState = {};
    for (const [k, t] of Object.entries(state)) {
      if (t.voice || (ownedId && k !== ownedId) || (t.done && (!outcome || t.outcome))) { next[k] = t; continue; }
      changed = true;
      next[k] = { ...t, done: true, outcome: t.outcome ?? outcome, endedAt: t.endedAt ?? num(d?.endedAt, now), steps: t.steps.map((s) => (s.status === "running" ? { ...s, status: "unreported", endedAt: s.endedAt ?? now } : s)) };
    }
    return changed ? next : state;
  }
  const id = d?.turnId;
  if (typeof id !== "string" || !id) return state;
  const cur = state[id];
  switch (ev) {
    case "turn.progress": {
      if (!cur || cur.done || typeof d.message !== "string" || typeof d.phase !== "string") return state;
      const progress = { phase: d.phase, message: d.message.slice(0, 300) };
      if (d.phase === "artifact" && Array.isArray(d.rows)) {
        const files = new Map((cur.files ?? []).map(file => [file.id,file]));
        for (const row of d.rows.slice(0,10)) {
          if (typeof row?.path === "string" && row.path.length <= 4096 &&
              typeof row.id === "string" && typeof row.sha256 === "string" &&
              /^[0-9a-f]{64}$/.test(row.sha256) && Number.isSafeInteger(row.size) && row.size > 0) {
            files.set(row.id, {id:row.id,path:row.path,size:row.size,sha256:row.sha256});
          }
        }
        return { ...state, [id]: { ...cur, progress, files:[...files.values()] } };
      }
      const messages = Array.isArray(d.rows) ? d.rows.slice(0, 10).filter((r: any) =>
        r && [r.sender, r.subject, r.date, r.preview].every(v => typeof v === "string")) : undefined;
      return { ...state, [id]: { ...cur, progress, ...(messages && { messages }) } };
    }
    case "turn.start":
      if (cur) return state;
      return { ...state, [id]: { id, startedAt: num(d.startedAt, now), done: false, steps: [] } };
    case "step": {
      if (typeof d.id !== "string" || (cur?.done && !cur.voice && (d.status === "running" || !cur.steps.some((step) => step.id === d.id)))) return state;
      const voice = isVoiceTurn(id);
      const t: Turn = cur ?? { id, startedAt: num(d.startedAt, now), done: voice, voice: voice || undefined, steps: [] };
      const prev = t.steps.find((s) => s.id === d.id);
      const step: Step = {
        id: d.id, kind: d.kind === "thinking" ? "thinking" : "tool",
        tool: typeof d.tool === "string" ? d.tool : prev?.tool,
        title: String(d.title ?? prev?.title ?? ""),
        detail: d.detail !== undefined ? String(d.detail) : prev?.detail,
        status: STATUSES.includes(d.status) ? d.status : prev?.status ?? "running",
        startedAt: num(d.startedAt, prev?.startedAt ?? now),
        endedAt: d.endedAt !== undefined ? num(d.endedAt, now) : prev?.endedAt,
        approvedBy: APPROVED.includes(d.approvedBy) ? d.approvedBy : prev?.approvedBy,
        ...(prev?.children ? { children: prev.children } : {}),
      };
      if (cur?.done && !cur.voice && prev?.status !== "unreported") return state;
      const steps = prev ? t.steps.map((s) => (s.id === step.id ? step : s)) : [...t.steps, step];
      return { ...state, [id]: { ...t, steps } };
    }
    case "agent.step": {
      if (!cur || (cur.done && !cur.voice)) return state;
      const pi = findSpawnParent(cur.steps);
      if (pi < 0) return state;
      const kids = appendChild(cur.steps[pi]!.children, d);
      if (!kids) return state;
      return { ...state, [id]: { ...cur, steps: cur.steps.map((s, k) => (k === pi ? { ...s, children: kids } : s)) } };
    }
    case "error":
      return cur && !cur.done && !cur.voice ? { ...state, [id]: { ...cur, outcome: "failed" } } : state;
    case "turn.end": {
      if (!cur) return state;
      const steps = cur.steps.map((s) => (s.status === "running" ? { ...s, status: "unreported" as const, endedAt: s.endedAt ?? num(d.endedAt, now) } : s));
      const interruptedUsage = readInterruptedUsage(d.interruptedUsage);
      return { ...state, [id]: { ...cur, steps, done: true, timings: d.timings, outcome: cur.outcome ?? readOutcome(d.outcome), endedAt: cur.endedAt ?? num(d.endedAt, now), stats: {
        steps: num(d.steps, steps.length), turns: num(d.turns, 1), outputTokens: num(d.outputTokens, 0), tokensPerSec: num(d.tokensPerSec, 0),
        ...(["reported", "estimated", "mixed", "unknown"].includes(d.outputTokenSource) ? { outputTokenSource: d.outputTokenSource } : {}),
        ...(interruptedUsage ? { interruptedUsage } : {}),
        ...(Number.isSafeInteger(d.observedInputTokens) && d.observedInputTokens >= 0 ? { observedInputTokens: d.observedInputTokens } : {}),
        ...(Number.isSafeInteger(d.observedThoughtTokens) && d.observedThoughtTokens >= 0 ? { observedThoughtTokens: d.observedThoughtTokens } : {}) } } };
    }
  }
  return state;
}
