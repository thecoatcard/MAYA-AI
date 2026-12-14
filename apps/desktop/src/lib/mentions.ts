/**
 * Pure text logic for the composer's `@` mentions and `/` commands. No DOM, no React: everything here is unit tested.
 * Mirrors the backend rules (packages/tools-fs/src/mentions.ts): `@` starts a mention only at line start or after
 * whitespace, never inside backtick spans or fences, `\@` and e-mail addresses are plain text.
 */
export interface Range { start: number; end: number }
export interface MentionCtx { kind: "mention"; query: string; range: Range; quoted: boolean }
export interface SlashCtx { kind: "slash"; query: string; range: Range }
export type TriggerCtx = MentionCtx | SlashCtx;

/** True when `index` sits inside a ``` fence or an inline `code` span. */
export function inCode(text: string, index: number): boolean {
  const before = text.slice(0, index);
  const fences = before.match(/```/g)?.length ?? 0;
  if (fences % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/```/g, "");
  return ((line.match(/`/g)?.length ?? 0) % 2) === 1;
}

const validStart = (text: string, at: number) => (at === 0 || /\s/.test(text[at - 1]!)) && !inCode(text, at);

/** The mention being typed at `caret`, or null. The range covers `@` through the caret (and a closing quote when present). */
export function findMention(text: string, caret: number): MentionCtx | null {
  if (caret < 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  const q = before.lastIndexOf('@"');
  if (q >= lineStart && !before.slice(q + 2).includes('"') && validStart(text, q)) {
    return { kind: "mention", query: before.slice(q + 2), range: { start: q, end: caret + (text[caret] === '"' ? 1 : 0) }, quoted: true };
  }
  let i = caret - 1;
  while (i >= 0 && !/[\s@]/.test(text[i]!)) i--;
  if (i < 0 || text[i] !== "@" || !validStart(text, i)) return null;
  const query = before.slice(i + 1);
  if (query.startsWith('"') || query.includes("`")) return null;
  return { kind: "mention", query, range: { start: i, end: caret }, quoted: false };
}

/** Slash command being typed: only at the very start of the input (after optional whitespace), still inside the first word. */
export function findSlash(text: string, caret: number): SlashCtx | null {
  const m = /^(\s*)\/([^\s]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  const rest = /^[^\s]*/.exec(text.slice(caret))![0];
  const query = m[2]! + rest;
  if (!/^[A-Za-z0-9_.:-]*$/.test(query)) return null;
  return { kind: "slash", query: m[2]!, range: { start: m[1]!.length, end: caret + rest.length } };
}

export const findTrigger = (text: string, caret: number): TriggerCtx | null => findSlash(text, caret) ?? findMention(text, caret);

/** Quote the path when it has whitespace or quote-ish characters (what the backend's insertText does). */
export const formatMention = (path: string): string => (/[\s"'`<>|*?]/.test(path) ? `@"${path.replace(/"/g, "")}"` : `@${path}`);

export interface Edit { text: string; caret: number }

/**
 * Replace the trigger range with the chosen suggestion. Directories (insertText ending in `/` or `/"`) keep the popup
 * open for drilling down: no trailing space and the caret stays before a closing quote. Everything else gets one space.
 */
export function applySuggestion(text: string, range: Range, insertText: string, mention = true): Edit {
  const ins = mention && !insertText.startsWith("@") ? `@${insertText}` : insertText;
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  if (mention && /\/"?$/.test(ins)) {
    return { text: before + ins + after, caret: before.length + ins.length - (ins.endsWith('"') ? 1 : 0) };
  }
  const needsSpace = !/^\s/.test(after);
  const trail = ins.endsWith(" ");
  const add = trail ? "" : needsSpace ? " " : "";
  const caret = before.length + ins.length + add.length + (!trail && !needsSpace && after.startsWith(" ") ? 1 : 0);
  return { text: before + ins + add + (trail && /^\s/.test(after) ? after.replace(/^[ \t]/, "") : after), caret };
}

export interface MentionToken { raw: string; path: string; quoted: boolean; start: number; end: number; lines?: string; kind: "file" | "dir" | "agent" | "mcp" }

const TRAIL = /[.,;:!?)\]}'>]+$/;
const LINES = /#L\d+(?:-L?\d+)?$/;

/** Completed `@` tokens in the text (same rules as the backend), in order. Used for the chip row above the input. */
export function extractMentions(text: string): MentionToken[] {
  const out: MentionToken[] = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!validStart(text, at)) continue;
    let raw: string, path: string, quoted = false;
    if (text[at + 1] === '"') {
      const close = text.indexOf('"', at + 2);
      const nl = text.indexOf("\n", at + 2);
      if (close === -1 || (nl !== -1 && nl < close) || close === at + 2) continue;
      raw = text.slice(at, close + 1); path = text.slice(at + 2, close); quoted = true;
    } else {
      const m = /^[^\s"`@]+/.exec(text.slice(at + 1));
      if (!m) continue;
      const body = m[0].replace(TRAIL, "");
      if (!body) continue;
      raw = `@${body}`; path = body;
    }
    const lines = LINES.exec(path)?.[0]?.slice(1);
    const clean = lines ? path.slice(0, path.length - lines.length - 1) : path;
    const kind = clean.endsWith("/") ? "dir" : /^agent-/.test(clean) ? "agent" : /^[A-Za-z0-9_-]+:[^\\/]/.test(clean) && !/^[A-Za-z]:[\\/]/.test(clean) ? "mcp" : "file";
    out.push({ raw, path: clean, quoted, start: at, end: at + raw.length, ...(lines ? { lines } : {}), kind });
  }
  return out;
}

/** Remove one mention token (and one adjoining space) from the text. */
export function removeMention(text: string, t: Pick<MentionToken, "start" | "end">): Edit {
  let { start, end } = t;
  if (text[end] === " ") end++;
  else if (start > 0 && text[start - 1] === " ") start--;
  return { text: text.slice(0, start) + text.slice(end), caret: start };
}

const MARKERS = ["\n\n<attached-context>", "\n\nThe user mentioned @agent-"];
/** What the user typed: session history stores the expanded text, so cut at the first attachment marker. */
export function stripAttachments(text: string): string {
  let cut = text.length;
  for (const m of MARKERS) { const i = text.indexOf(m); if (i !== -1 && i < cut) cut = i; }
  return text.slice(0, cut);
}

/** `/name args` -> parts, or null when the text is not a slash command. */
export function parseSlashText(text: string): { name: string; args: string } | null {
  const m = /^\s*\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?:\s+([\s\S]*))?$/.exec(text);
  return m ? { name: m[1]!, args: (m[2] ?? "").trim() } : null;
}

/** Desktop built-ins that the sidecar consumes itself (no model turn, no user bubble). */
export const DESKTOP_COMMANDS: ReadonlySet<string> = new Set(["mode", "clear", "new"]);
export const isDesktopCommand = (text: string): boolean => { const p = parseSlashText(text); return !!p && DESKTOP_COMMANDS.has(p.name.toLowerCase()); };

/** Retired commands must never be forwarded as normal chat, Voice or clarification text. */
export const RETIRED_FILE_UNDO_NOTICE = "Agent file Undo is no longer available.";
export const isRetiredDesktopCommand = (text: string): boolean => {
  const name = parseSlashText(text)?.name.toLowerCase();
  return name === "undo" || name === "checkpoints";
};

/** Single-line `/name` or `/name ` with nothing after it: the case that shows the argument-hint ghost text. */
export function slashHintName(text: string): string | null {
  const m = /^\s*\/([A-Za-z0-9][A-Za-z0-9_.:-]*)[ \t]?$/.exec(text);
  return m ? m[1]! : null;
}

/* ---------- Up-arrow history (Claude Code parity) ---------- */
export interface HistState { index: number; draft: string }
export const HIST_START: HistState = { index: -1, draft: "" };

/** Typed messages, oldest first, without attachment expansion and consecutive duplicates. */
export function userHistory(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) { const s = stripAttachments(t).trim(); if (s && out[out.length - 1] !== s) out.push(s); }
  return out;
}

/** Next history step, or null when the key should keep its normal meaning (caller decides whether the caret allows it). */
export function historyStep(h: HistState, history: string[], dir: "up" | "down", current: string): { state: HistState; text: string } | null {
  const nav = h.index >= 0 && current === history[h.index];
  if (dir === "up") {
    if (!history.length) return null;
    if (!nav) { if (current.trim() !== "") return null; const index = history.length - 1; return { state: { index, draft: current }, text: history[index]! }; }
    const index = Math.max(0, h.index - 1);
    return { state: { index, draft: h.draft }, text: history[index]! };
  }
  if (!nav) return null;
  if (h.index >= history.length - 1) return { state: HIST_START, text: h.draft };
  return { state: { index: h.index + 1, draft: h.draft }, text: history[h.index + 1]! };
}

/** Insert a mention at the caret with a space on each side where needed. */
export function insertMention(text: string, caret: number, mention: string): Edit {
  const before = text.slice(0, caret);
  const after = text.slice(caret);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = /^\s/.test(after) ? "" : " ";
  const ins = lead + mention + trail;
  return { text: before + ins + after, caret: before.length + ins.length };
}

/** Workspace-relative forward-slash path for a file the user dropped, or null when it lies outside the working folder. */
export function workspaceRelative(path: string, cwd: string): string | null {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(path), root = norm(cwd);
  const absolute = /^([A-Za-z]:)?\//.test(p);
  if (!absolute) return p.split("/").includes("..") || !p ? null : p.replace(/^\.\//, "");
  if (p.toLowerCase() === root.toLowerCase() || !p.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return null;
  const rel = p.slice(root.length + 1);
  return rel.split("/").includes("..") ? null : rel;
}
