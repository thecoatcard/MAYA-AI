import { appendChild, findSpawnParent, type ChildStep } from "../lib/extensions.js";

/** Pure reducer folding `turn.start` / `step` / `turn.end` events into per-turn work logs. */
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
export interface TurnStats { steps: number; turns: number; outputTokens: number; tokensPerSec: number }
export interface Turn {
  id: string; startedAt: number; endedAt?: number; done: boolean; voice?: boolean;
  steps: Step[]; stats?: TurnStats;
}
export type TurnsState = Record<string, Turn>;

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const STATUSES = ["running", "done", "error", "denied"];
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
        ...turn, done: true, endedAt: turn.endedAt ?? now,
        steps: turn.steps.map((step) => step.status === "running"
          ? { ...step, status: "error", endedAt: step.endedAt ?? now, detail: "Interrupted; outcome unknown." } : step),
      };
    }
    return changed ? next : state;
  }
  if (ev === "chat.done") {
    let changed = false;
    const next: TurnsState = {};
    for (const [k, t] of Object.entries(state)) {
      if (t.done || t.voice) { next[k] = t; continue; }
      changed = true;
      next[k] = { ...t, done: true, endedAt: t.endedAt ?? now, steps: t.steps.map((s) => (s.status === "running" ? { ...s, status: "unreported", endedAt: s.endedAt ?? now } : s)) };
    }
    return changed ? next : state;
  }
  const id = d?.turnId;
  if (typeof id !== "string" || !id) return state;
  const cur = state[id];
  switch (ev) {
    case "turn.start":
      if (cur && !cur.done) return state;
      return { ...state, [id]: { id, startedAt: num(d.startedAt, now), done: false, steps: [] } };
    case "step": {
      if (typeof d.id !== "string") return state;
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
      const steps = prev ? t.steps.map((s) => (s.id === step.id ? step : s)) : [...t.steps, step];
      return { ...state, [id]: { ...t, steps } };
    }
    case "agent.step": {
      if (!cur) return state;
      const pi = findSpawnParent(cur.steps);
      if (pi < 0) return state;
      const kids = appendChild(cur.steps[pi]!.children, d);
      if (!kids) return state;
      return { ...state, [id]: { ...cur, steps: cur.steps.map((s, k) => (k === pi ? { ...s, children: kids } : s)) } };
    }
    case "turn.end": {
      if (!cur) return state;
      const steps = cur.steps.map((s) => (s.status === "running" ? { ...s, status: "unreported" as const, endedAt: s.endedAt ?? num(d.endedAt, now) } : s));
      return { ...state, [id]: { ...cur, steps, done: true, endedAt: num(d.endedAt, now), stats: {
        steps: num(d.steps, steps.length), turns: num(d.turns, 1), outputTokens: num(d.outputTokens, 0), tokensPerSec: num(d.tokensPerSec, 0) } } };
    }
  }
  return state;
}
