import type { Step } from "../../hooks/useTurns.js";

/** Pure log of every agent step across chat turns and background tasks (the Output panel). Unit tested. */
export interface LogEntry { key: string; source: "chat" | "task"; /** turn id or task id */ owner: string; step: Step }
export interface LogState { entries: LogEntry[]; closedTurns?: readonly string[] }
export const EMPTY_LOG: LogState = { entries: [] };
export const MAX_LOG = 500;

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const STATUSES = ["running", "done", "error", "denied", "unreported"];

/** Keep recently closed scopes even if no row existed at completion or visible rows are cleared. */
export function rememberClosedTurns(previous: readonly string[] = [], owners: readonly string[]): readonly string[] {
  const added = owners.filter((owner) => !previous.includes(owner));
  return added.length ? [...previous, ...new Set(added)].slice(-MAX_LOG) : previous;
}

function put(s: LogState, e: LogEntry): LogState {
  const i = s.entries.findIndex((x) => x.key === e.key);
  if (i >= 0) return { ...s, entries: s.entries.map((x, k) => (k === i ? e : x)) };
  const entries = [...s.entries, e];
  return { ...s, entries: entries.length > MAX_LOG ? entries.slice(entries.length - MAX_LOG) : entries };
}

export function reduceLog(s: LogState, ev: string, d: any, now = Date.now()): LogState {
  if (ev === "step" && typeof d?.id === "string" && typeof d?.turnId === "string" && d.kind !== "thinking") {
    if (s.closedTurns?.includes(d.turnId)) return s;
    const key = `c:${d.turnId}/${d.id}`;
    const prev = s.entries.find((x) => x.key === key)?.step;
    if (prev && prev.status !== "running" && (!STATUSES.includes(d.status) || d.status === "running")) return s;
    const step: Step = {
      id: d.id, kind: "tool", tool: typeof d.tool === "string" ? d.tool : prev?.tool, title: String(d.title ?? prev?.title ?? ""),
      detail: d.detail !== undefined ? String(d.detail) : prev?.detail,
      status: STATUSES.includes(d.status) ? d.status : prev?.status ?? "running",
      startedAt: num(d.startedAt, prev?.startedAt ?? now), endedAt: d.endedAt !== undefined ? num(d.endedAt, now) : prev?.endedAt,
      approvedBy: prev?.approvedBy ?? (["mode:auto-edit", "mode:allow-all", "rule", "user"].includes(d.approvedBy) ? d.approvedBy : undefined),
    };
    return put(s, { key, source: "chat", owner: d.turnId, step });
  }
  if (ev === "task.step" && typeof d?.taskId === "string" && d?.step && typeof d.step.id === "string") {
    const st = d.step;
    const key = `t:${d.taskId}/${st.id}`;
    const startedAt = num(st.startedAt, now);
    const status = STATUSES.includes(st.status) ? st.status : "running";
    const step: Step = { id: st.id, kind: "tool", tool: String(st.name ?? "tool"), title: String(st.name ?? "tool"), detail: typeof st.summary === "string" ? st.summary : typeof st.error === "string" ? st.error : undefined, status, startedAt, endedAt: status === "running" ? undefined : startedAt + num(st.ms, 0) };
    return put(s, { key, source: "task", owner: d.taskId, step });
  }
  if (ev === "chat.done" || ev === "turn.end" || ev === "sidecar.disconnected") {
    const turn = typeof d?.turnId === "string" && d.turnId ? d.turnId : undefined;
    const disconnected = ev === "sidecar.disconnected";
    if (!disconnected && !turn) return s;
    const open = (x: LogEntry) => x.source === "chat" && x.step.status === "running" && (disconnected || x.owner === turn);
    const affected = s.entries.filter(open);
    const closedTurns = rememberClosedTurns(s.closedTurns, turn && !disconnected ? [turn] : affected.map((x) => x.owner));
    if (!affected.length && (closedTurns === s.closedTurns || !closedTurns.length)) return s;
    return { ...s, closedTurns, entries: s.entries.map((x) => (open(x) ? { ...x, step: { ...x.step, status: "unreported" as const, endedAt: x.step.endedAt ?? num(d?.endedAt, now) } } : x)) };
  }
  return s;
}

export interface LogOwner { id: string; source: "chat" | "task"; count: number; startedAt: number; failed: number }
/** Distinct turns / tasks in log order, for the filter. */
export function logOwners(s: LogState): LogOwner[] {
  const m = new Map<string, LogOwner>();
  for (const e of s.entries) {
    const k = `${e.source}:${e.owner}`;
    const o = m.get(k) ?? { id: e.owner, source: e.source, count: 0, startedAt: e.step.startedAt, failed: 0 };
    o.count++; if (e.step.status === "error") o.failed++;
    m.set(k, o);
  }
  return [...m.values()];
}

/** `all`, `chat`, `task` (every task), or a specific `chat:<turn>` / `task:<id>`. */
export function filterLog(s: LogState, filter: string): LogEntry[] {
  if (filter === "all") return s.entries;
  if (filter === "chat" || filter === "task") return s.entries.filter((e) => e.source === filter);
  const i = filter.indexOf(":");
  const src = filter.slice(0, i), id = filter.slice(i + 1);
  return s.entries.filter((e) => e.source === src && e.owner === id);
}
