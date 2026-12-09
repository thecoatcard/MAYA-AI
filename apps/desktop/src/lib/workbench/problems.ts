import { toolLabel } from "../toolLabels.js";

/** Pure aggregation behind the Problems panel and the status bar counts. Unit tested. */
export type Severity = "error" | "warning";
export type ProblemSource = "tool" | "permission" | "notice" | "error" | "mcp" | "task";
export type ProblemTarget = { kind: "chat"; itemId?: string; turnId?: string } | { kind: "task"; id: string } | { kind: "mcp"; server: string };
export interface Problem { key: string; severity: Severity; source: ProblemSource; title: string; message: string; ts: number; target?: ProblemTarget }
export interface ProblemsState { items: Problem[] }
export const EMPTY_PROBLEMS: ProblemsState = { items: [] };
export const MAX_PROBLEMS = 200;

export type ProblemAction =
  | { type: "event"; ev: string; d: any; now?: number }
  | { type: "notice"; id: string; text: string; error?: boolean; ts?: number }
  | { type: "tasks"; tasks: { id: string; title: string; status: string; result?: string }[]; now?: number }
  | { type: "dismiss"; key: string }
  | { type: "clear" }
  /** a new / loaded conversation: problems that point into the old chat are no longer reachable */
  | { type: "resetChat" };

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function upsert(s: ProblemsState, p: Problem): ProblemsState {
  const i = s.items.findIndex((x) => x.key === p.key);
  if (i < 0) {
    const items = [...s.items, p];
    return { items: items.length > MAX_PROBLEMS ? items.slice(items.length - MAX_PROBLEMS) : items };
  }
  const cur = s.items[i]!;
  // same report again (a step re-emitting its final state): nothing to change
  if (cur.message === p.message && cur.severity === p.severity && cur.title === p.title) return s;
  return { items: s.items.map((x, k) => (k === i ? p : x)) };
}
const remove = (s: ProblemsState, key: string): ProblemsState => (s.items.some((x) => x.key === key) ? { items: s.items.filter((x) => x.key !== key) } : s);

export function reduceProblems(s: ProblemsState, a: ProblemAction): ProblemsState {
  switch (a.type) {
    case "clear": return s.items.length ? EMPTY_PROBLEMS : s;
    case "dismiss": return remove(s, a.key);
    case "resetChat": return s.items.some((x) => x.target?.kind === "chat") ? { items: s.items.filter((x) => x.target?.kind !== "chat") } : s;
    case "notice": {
      const key = `notice:${a.id}`;
      if (s.items.some((x) => x.key === key)) return s;
      return upsert(s, { key, severity: a.error ? "error" : "warning", source: a.error ? "error" : "notice", title: a.error ? "Error" : "Warning", message: a.text, ts: a.ts ?? Date.now(), target: { kind: "chat", itemId: a.id } });
    }
    case "tasks": {
      let next = s;
      for (const t of a.tasks) {
        const key = `task:${t.id}`;
        if (t.status === "failed") {
          if (!next.items.some((x) => x.key === key)) next = upsert(next, { key, severity: "error", source: "task", title: `Task failed: ${t.title}`.slice(0, 120), message: (t.result ?? "The task failed. Open it to see the steps.").slice(0, 300), ts: num(a.now, Date.now()), target: { kind: "task", id: t.id } });
        } else next = remove(next, key); // re-run / cancelled: the failure is stale
      }
      return next;
    }
    case "event": {
      const { ev, d } = a; const now = num(a.now, Date.now());
      if (ev === "step" && d?.kind !== "thinking" && typeof d?.id === "string" && (d.status === "error" || d.status === "denied")) {
        const denied = d.status === "denied";
        const title = d.tool ? toolLabel(d.tool) : String(d.title ?? "Tool");
        return upsert(s, {
          key: `step:${d.id}`, severity: denied ? "warning" : "error", source: denied ? "permission" : "tool",
          title: denied ? `${title}: permission denied` : `${title} failed`, message: String(d.error ?? d.detail ?? (denied ? "The action was not allowed." : "The tool reported an error.")).slice(0, 300), ts: now,
          target: { kind: "chat", turnId: typeof d.turnId === "string" ? d.turnId : undefined },
        });
      }
      if (ev === "task.step" && typeof d?.taskId === "string" && d?.step && typeof d.step.id === "string" && (d.step.status === "error" || d.step.status === "denied")) {
        const denied = d.step.status === "denied";
        return upsert(s, {
          key: `tstep:${d.taskId}/${d.step.id}`, severity: denied ? "warning" : "error", source: denied ? "permission" : "tool",
          title: `${toolLabel(String(d.step.name ?? "tool"))}${denied ? ": permission denied" : " failed"}`, message: String(d.step.error ?? d.step.summary ?? "").slice(0, 300) || (denied ? "The action was not allowed." : "The tool reported an error."), ts: now,
          target: { kind: "task", id: d.taskId },
        });
      }
      if (ev === "mcp.status" && typeof d?.server === "string") {
        const key = `mcp:${d.server}`;
        if (d.status === "error") return upsert(s, { key, severity: "error", source: "mcp", title: `MCP server ${d.server}`, message: String(d.error ?? "The server reported an error.").slice(0, 300), ts: now, target: { kind: "mcp", server: d.server } });
        return remove(s, key); // connected / disabled / stopped: resolved
      }
      return s;
    }
  }
}

export function problemCounts(s: ProblemsState): { errors: number; warnings: number; total: number } {
  let errors = 0, warnings = 0;
  for (const p of s.items) { if (p.severity === "error") errors++; else warnings++; }
  return { errors, warnings, total: errors + warnings };
}

export type ProblemFilter = "all" | Severity;
/** Newest first, optionally only one severity. */
export function visibleProblems(s: ProblemsState, filter: ProblemFilter = "all"): Problem[] {
  return s.items.filter((p) => filter === "all" || p.severity === filter).slice().sort((a, b) => b.ts - a.ts);
}
