import { rememberClosedTurns } from "./outputLog.js";

/** Pure model of the Terminal panel: one record per shell command, folded from `step` / `tool.output` / `task.step` events. Unit tested. */
export const TERM_MAX_CHARS = 20_000;
export const TERM_MAX_COMMANDS = 50;

export type TermStatus = "running" | "done" | "error" | "unreported";
export interface TermCommand {
  id: string; command: string; status: TermStatus; startedAt: number; endedAt?: number;
  text: string; /** earlier output was dropped to stay under the cap */ truncated: boolean; /** any stderr text was seen */ hasErr: boolean;
  turnId?: string; taskId?: string; approvedBy?: string;
}
export interface TermState { items: TermCommand[]; closedTurns?: readonly string[] }
export const EMPTY_TERM: TermState = { items: [] };

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
/** Remove colour / cursor escape codes and resolve carriage-return rewrites (progress bars) to the final text of each line. */
export function stripAnsi(s: string): string {
  const t = s.replace(ANSI, "").replace(/\r\n/g, "\n");
  if (!t.includes("\r")) return t;
  return t.split("\n").map((line) => { const i = line.lastIndexOf("\r"); return i < 0 ? line : line.slice(i + 1) || line.slice(0, i); }).join("\n");
}

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const isBash = (tool: unknown) => typeof tool === "string" && /^(bash|sh|shell|powershell|pwsh|cmd|exec)$/i.test(tool);
export const terminalTurnKey = (id: string, turnId?: string) => turnId ? "chat:" + JSON.stringify([turnId, id]) : id;
const keyOf = (id: string, taskId?: string, turnId?: string) => taskId ? `${taskId}/${id}` : terminalTurnKey(id, turnId);

/** Append `add` to `text` keeping at most TERM_MAX_CHARS, cutting at a line boundary when one is near. */
export function appendCapped(text: string, add: string, max = TERM_MAX_CHARS): { text: string; truncated: boolean } {
  let joined = text + add;
  if (joined.length <= max) return { text: joined, truncated: false };
  joined = joined.slice(joined.length - max);
  const nl = joined.indexOf("\n");
  if (nl >= 0 && nl < 200) joined = joined.slice(nl + 1);
  return { text: joined, truncated: true };
}

const trim = (items: TermCommand[]): TermCommand[] => (items.length > TERM_MAX_COMMANDS ? items.slice(items.length - TERM_MAX_COMMANDS) : items);
const patch = (s: TermState, key: string, f: (c: TermCommand) => TermCommand): TermState => {
  let hit = false;
  const items = s.items.map((c) => (c.id === key ? ((hit = true), f(c)) : c));
  return hit ? { ...s, items } : s;
};
const stepStatus = (v: unknown): TermStatus => (v === "done" || v === "unreported" ? v : v === "error" || v === "denied" ? "error" : "running");

export function reduceTerminal(s: TermState, ev: string, d: any, now = Date.now()): TermState {
  if (ev === "chat.done" || ev === "turn.end" || ev === "sidecar.disconnected") {
    const turn = typeof d?.turnId === "string" && d.turnId ? d.turnId : undefined;
    const disconnected = ev === "sidecar.disconnected";
    if (!disconnected && !turn) return s;
    const open = (c: TermCommand) => c.status === "running" && !c.taskId && (disconnected || c.turnId === turn);
    const affected = s.items.filter(open);
    const closedTurns = rememberClosedTurns(s.closedTurns, turn && !disconnected ? [turn] : affected.flatMap((c) => c.turnId ? [c.turnId] : []));
    if (!affected.length && (closedTurns === s.closedTurns || !closedTurns.length)) return s;
    return { ...s, closedTurns, items: s.items.map((c) => (open(c) ? { ...c, status: "unreported", endedAt: c.endedAt ?? num(d?.endedAt, now) } : c)) };
  }
  if (ev === "step" && d?.kind !== "thinking" && isBash(d?.tool) && typeof d?.id === "string") {
    if (typeof d.turnId === "string" && s.closedTurns?.includes(d.turnId)) return s;
    const key = terminalTurnKey(d.id, typeof d.turnId === "string" ? d.turnId : undefined);
    const status = stepStatus(d.status);
    const cmd = typeof d.detail === "string" ? d.detail : "";
    const prev = s.items.find((c) => c.id === key);
    if (!prev) {
      const c: TermCommand = { id: key, command: cmd, status, startedAt: num(d.startedAt, now), endedAt: status === "running" ? undefined : num(d.endedAt, now), text: "", truncated: false, hasErr: false, turnId: typeof d.turnId === "string" ? d.turnId : undefined, approvedBy: typeof d.approvedBy === "string" ? d.approvedBy : undefined };
      return { ...s, items: trim([...s.items, c]) };
    }
    if (prev.status === "unreported" || (prev.status !== "running" && status === "running")) return s;
    return patch(s, key, (c) => ({ ...c, command: cmd || c.command, status, endedAt: status === "running" ? c.endedAt : num(d.endedAt, c.endedAt ?? now), approvedBy: typeof d.approvedBy === "string" ? d.approvedBy : c.approvedBy }));
  }
  if (ev === "task.step" && typeof d?.taskId === "string" && d?.step && isBash(d.step.name) && typeof d.step.id === "string") {
    const key = keyOf(d.step.id, d.taskId);
    const st = d.step;
    const status = stepStatus(st.status);
    const prev = s.items.find((c) => c.id === key);
    const startedAt = num(st.startedAt, now);
    if (!prev) return { ...s, items: trim([...s.items, { id: key, command: String(st.summary ?? ""), status, startedAt, endedAt: status === "running" ? undefined : startedAt + num(st.ms, 0), text: "", truncated: false, hasErr: false, taskId: d.taskId }]) };
    return patch(s, key, (c) => ({ ...c, command: String(st.summary ?? c.command), status, endedAt: status === "running" ? c.endedAt : startedAt + num(st.ms, 0) }));
  }
  if (ev === "tool.output") {
    const id = typeof d?.id === "string" ? d.id : "";
    const raw = typeof d?.text === "string" ? d.text : "";
    if (!id || !raw || (!d.taskId && typeof d.turnId === "string" && s.closedTurns?.includes(d.turnId))) return s;
    const key = keyOf(id, typeof d.taskId === "string" ? d.taskId : undefined, typeof d.turnId === "string" ? d.turnId : undefined);
    const add = stripAnsi(raw);
    const err = d?.stream === "stderr";
    const prev = s.items.find((c) => c.id === key);
    if (!prev) return { ...s, items: trim([...s.items, { id: key, command: "", status: "running", startedAt: now, text: add, truncated: false, hasErr: err, turnId: typeof d.turnId === "string" ? d.turnId : undefined, taskId: typeof d.taskId === "string" ? d.taskId : undefined }]) };
    if (prev.status === "unreported") return s;
    return patch(s, key, (c) => { const a = appendCapped(c.text, add); return { ...c, text: a.text, truncated: c.truncated || a.truncated, hasErr: c.hasErr || err }; });
  }
  return s;
};

export const runningCommands = (s: TermState) => s.items.reduce((n, c) => n + (c.status === "running" ? 1 : 0), 0);
export const clearFinished = (s: TermState): TermState => (s.items.some((c) => c.status !== "running") ? { ...s, items: s.items.filter((c) => c.status === "running") } : s);

/** Auto-scroll: stay glued to the end unless the user scrolled up more than `slack` px. */
export function isAtBottom(scrollHeight: number, scrollTop: number, clientHeight: number, slack = 24): boolean {
  return scrollHeight - scrollTop - clientHeight <= slack;
}
/** What to do after a new chunk arrived: `stick` = whether to jump to the end, `scrollTo` = target scrollTop when sticking. */
export function followOutput(stick: boolean, scrollHeight: number, clientHeight: number): { stick: boolean; scrollTo: number | null } {
  return stick ? { stick: true, scrollTo: Math.max(0, scrollHeight - clientHeight) } : { stick: false, scrollTo: null };
}

/** Case-insensitive search. Returns the matching line numbers (0-based) and the total hit count. */
export function searchLines(text: string, query: string): { lines: number[]; hits: number } {
  const q = query.trim().toLowerCase();
  if (!q) return { lines: [], hits: 0 };
  const lines: number[] = []; let hits = 0;
  text.split("\n").forEach((l, i) => {
    const low = l.toLowerCase();
    let from = 0, n = 0;
    for (let at = low.indexOf(q, from); at >= 0; at = low.indexOf(q, from)) { n++; from = at + q.length; }
    if (n) { lines.push(i); hits += n; }
  });
  return { lines, hits };
}

/** Split a line into plain / matching parts for highlighting. */
export function splitMatches(line: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text: line, hit: false }];
  const low = line.toLowerCase();
  const out: { text: string; hit: boolean }[] = [];
  let from = 0;
  for (let at = low.indexOf(q, from); at >= 0; at = low.indexOf(q, from)) {
    if (at > from) out.push({ text: line.slice(from, at), hit: false });
    out.push({ text: line.slice(at, at + q.length), hit: true });
    from = at + q.length;
  }
  if (from < line.length) out.push({ text: line.slice(from), hit: false });
  return out.length ? out : [{ text: line, hit: false }];
}

/** Plain-text export of one command (header line + output) for "Copy output". */
export const commandAsText = (c: Pick<TermCommand, "command" | "text">) => `${c.command ? `$ ${c.command}\n` : ""}${c.text}`;
