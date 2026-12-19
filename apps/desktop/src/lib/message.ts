import type { ChatItem, ChatMsg } from "./types.js";
import { extractMentions } from "./mentions.js";
export { splitAttachments } from "../../shared/inlineAttachments.js";
import { splitAttachments } from "../../shared/inlineAttachments.js";
import type { UiError } from "./errors.js";
import type { TurnsState, Turn } from "../hooks/useTurns.js";

/** A rendered row of the thread, derived purely from chat items + turns. */
export type Row =
  | { kind: "user"; key: string; msg: ChatMsg }
  | { kind: "model"; key: string; msg: ChatMsg; prevUser?: ChatMsg }
  | { kind: "turn"; key: string; turn: Turn; msgs: ChatMsg[]; prevUser?: ChatMsg }
  | { kind: "voice"; key: string; turn: Turn }
  | { kind: "tool"; key: string; name: string; status: string }
  | { kind: "notice"; key: string; text: string; tone?: "info"; error?: UiError; retryText?: ChatMsg };

export function groupRows(items: ChatItem[], turns: TurnsState): Row[] {
  const workIds = new Set<string>();
  for (const i of items) if (i.kind === "work") workIds.add(i.turnId);
  const byTurn = new Map<string, ChatMsg[]>();
  for (const it of items) {
    if (it.kind === "msg" && it.role === "model" && it.turnId && workIds.has(it.turnId)) {
      const l = byTurn.get(it.turnId); if (l) l.push(it); else byTurn.set(it.turnId, [it]);
    }
  }
  const rows: Row[] = [];
  const owners = new Map<string, ChatMsg | undefined>();
  let prevUser: ChatMsg | undefined;
  for (const it of items) {
    if (it.kind === "tool") { if (!(it.turnId && workIds.has(it.turnId))) rows.push({ kind: "tool", key: it.id, name: it.name, status: it.status }); continue; }
    if (it.kind === "notice") {
      const retryText = it.turnId ? owners.get(it.turnId) : prevUser;
      rows.push({ kind: "notice", key: it.id, text: it.text, tone: it.tone, ...(it.error ? { error: it.error, retryText } : {}) });
      continue;
    }
    if (it.kind === "work") {
      owners.set(it.turnId, prevUser);
      const turn = turns[it.turnId];
      if (!turn) continue;
      if (turn.voice) rows.push({ kind: "voice", key: it.id, turn });
      else rows.push({ kind: "turn", key: it.id, turn, msgs: byTurn.get(it.turnId) ?? [], prevUser });
      continue;
    }
    if (it.role === "model" && it.turnId && workIds.has(it.turnId)) continue;
    if (it.role === "user") { prevUser = it; rows.push({ kind: "user", key: it.id, msg: it }); }
    else rows.push({ kind: "model", key: it.id, msg: it, prevUser });
  }
  return rows;
}

/** Replaying a plain prompt is deliberate. Replay involving a file/image/mention must be restaged by the user. */
export function regenerationNeedsContext(msg: ChatMsg): boolean {
  return msg.via === "voice" || msg.isClarification === true || !msg.text.trim() || !!msg.images?.length || !!msg.attachmentNames?.length ||
    !!msg.mentions?.length || splitAttachments(msg.text).files.length > 0 || extractMentions(msg.text).length > 0 || /^\s*\//.test(msg.text);
}

/** Best-effort plain text from markdown (for "Copy message"). */
export function toPlainText(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/^\s{0,3}```[^\n]*\n?/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?(?:\[![A-Z]+\]\s*)?/gm, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function fmtClock(ts: number | undefined): string {
  if (!ts) return "";
  try { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); } catch { return ""; }
}
export function fmtFull(ts: number | undefined): string {
  if (!ts) return "";
  try { return new Date(ts).toLocaleString(); } catch { return ""; }
}

/** Window the rows: keep the last `limit`, report how many are hidden. */
export function windowRows<T>(rows: T[], limit: number): { rows: T[]; hidden: number } {
  const hidden = Math.max(0, rows.length - limit);
  return { rows: hidden ? rows.slice(hidden) : rows, hidden };
}
