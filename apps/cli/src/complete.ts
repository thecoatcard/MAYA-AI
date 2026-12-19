/**
 * Interactive `@` / `/` completion for the CLI line editor.
 *
 * Pure logic (trigger detection, menu state, applying a choice, rendering) is separated from the thin readline glue
 * (`CompletionUI`), so it is unit-testable without a TTY. Piped / non-TTY input never constructs the UI.
 */

export type TriggerKind = "mention" | "command";
export interface Trigger { kind: TriggerKind; /** index of the `@` or `/` */ start: number; /** index just after the token (cursor or end of the word) */ end: number; query: string }

/**
 * What is the cursor completing? `/` only counts at the very start of the line (inside the first word); `@` counts at
 * the start of a token (line start or after whitespace/opening punctuation) and may be quoted (`@"my fi`).
 */
export function findTrigger(line: string, cursor: number): Trigger | undefined {
  const head = line.slice(0, cursor);
  if (head.startsWith("/") && !/\s/.test(head)) {
    const m = /^\S*/.exec(line.slice(cursor))![0];
    return { kind: "command", start: 0, end: cursor + m.length, query: head.slice(1) };
  }
  // quoted mention: @"partial path
  const q = /(^|[\s([{,;=])@"([^"\n]*)$/.exec(head);
  if (q) {
    const suffix = /^[^"\r\n]*"/.exec(line.slice(cursor));
    return { kind: "mention", start: head.length - q[2].length - 2, end: cursor + (suffix?.[0].length ?? 0), query: q[2] };
  }
  const m = /(^|[\s([{,;=])@([^\s"'`<>|*?]*)$/.exec(head);
  if (!m) return undefined;
  const rest = /^[^\s"'`<>|*?]*/.exec(line.slice(cursor))![0];
  return { kind: "mention", start: head.length - m[2].length - 1, end: cursor + rest.length, query: m[2] };
}

export interface MenuItem { label: string; insertText: string; detail?: string; kind: string }
export interface MenuState { trigger: Trigger; items: MenuItem[]; index: number }

export const MENU_ROWS = 8;

export function openMenu(trigger: Trigger, items: MenuItem[]): MenuState | undefined {
  return items.length ? { trigger, items, index: 0 } : undefined;
}

/** Wrap-around selection move. */
export function moveSelection(m: MenuState, delta: number): MenuState {
  const n = m.items.length;
  return { ...m, index: ((m.index + delta) % n + n) % n };
}

/** The line after accepting the highlighted item: the token is replaced, the cursor lands after it. */
export function applySelection(line: string, m: MenuState): { line: string; cursor: number } {
  const it = m.items[m.index];
  let ins = it.insertText;
  // a mention directory keeps the menu logic simple: trailing "/" stays so the user can keep drilling down; files get a space
  const tail = line.slice(m.trigger.end);
  const isDir = ins.endsWith("/") || ins.endsWith('/"');
  if (!isDir && !ins.endsWith(" ") && !tail.startsWith(" ")) ins += " ";
  let skip = 0;
  if (tail.startsWith(" ")) { ins = ins.trimEnd(); skip = isDir ? 0 : 1; }
  if (ins.endsWith('/"')) ins = ins.slice(0, -1); // reopen-able quoted dir: `@"my dir/`
  const out = line.slice(0, m.trigger.start) + ins + tail;
  return { line: out, cursor: m.trigger.start + ins.length + skip };
}

/** True when the typed token already equals the highlighted item (so Enter should submit instead of accepting again). */
export function alreadyAccepted(line: string, m: MenuState): boolean {
  const typed = line.slice(m.trigger.start, m.trigger.end);
  const it = m.items[m.index];
  return typed === it.insertText.trimEnd();
}

const ESC = String.fromCharCode(27);
const dim = (t: string) => `${ESC}[2m${t}${ESC}[0m`;
const inv = (t: string) => `${ESC}[7m${t}${ESC}[27m`;

/** Rendered menu rows (a window of MENU_ROWS around the selection) with a footer hint. Each row fits `width` columns. */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const safeText = (value: string) => value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "");
const cells = (part: string) => /[\p{Extended_Pictographic}\p{Regional_Indicator}\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u.test(part) ? 2 : /^\p{Mark}+$/u.test(part) ? 0 : 1;
const columns = (text: string) => [...graphemes.segment(text)].reduce((sum, { segment }) => sum + cells(segment), 0);
const trimCells = (text: string, max: number) => {
  if (max < 1) return "";
  const safe = safeText(text);
  if (columns(safe) <= max) return safe;
  let out = "", used = 0;
  for (const { segment } of graphemes.segment(safe)) {
    if (used + cells(segment) >= max) break;
    out += segment; used += cells(segment);
  }
  return out + ".";
};

export function renderMenu(m: MenuState, width: number): string[] {
  width = Math.floor(width) - 1; // reserve the terminal's autowrap column
  if (width < 3) return [];
  const rows = Math.min(MENU_ROWS, m.items.length);
  const top = Math.max(0, Math.min(m.index - Math.floor(rows / 2), m.items.length - rows));
  const labelW = Math.min(40, width - 2, Math.max(...m.items.slice(top, top + rows).map((i) => columns(safeText(i.label)))));
  const out: string[] = [];
  for (let i = top; i < top + rows; i++) {
    const it = m.items[i];
    const trimmed = trimCells(it.label, labelW);
    const label = trimmed + " ".repeat(labelW - columns(trimmed));
    const room = Math.max(0, width - labelW - 5);
    const detail = it.detail && room > 8 ? "  " + dim(trimCells(it.detail, room)) : "";
    const row = `  ${label}${detail}`;
    out.push(i === m.index ? inv(`> ${label}`) + detail : row);
  }
  out.push(dim(trimCells(`  ${m.index + 1}/${m.items.length}  up/down select, Tab/Enter accept, Esc close`, width)));
  return out;
}

// ------------------------------------------------------------------ readline glue

interface RlLike {
  line: string;
  cursor: number;
  write(data: string | null, key?: { ctrl?: boolean; name?: string }): void;
  getCursorPos(): { rows: number; cols: number };
  _ttyWrite?: (s: string, key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean }) => void;
}

export type Fetcher = (kind: TriggerKind, query: string) => Promise<MenuItem[]>;

/**
 * Wraps a readline Interface's key handling. While `enabled` (only at the main prompt), typing after `@` or at the start of
 * a `/` line shows a menu under the prompt: Up/Down move, Tab/Enter accept, Esc closes. Everything else is untouched.
 */
export class CompletionUI {
  enabled = false;
  private menu?: MenuState;
  private drawn = 0;
  private seq = 0;
  private internal = false;
  private dismissed?: string; // "<start>:<query>" of a token the user closed with Esc
  constructor(private rl: RlLike, private out: { write(s: string): unknown; columns?: number }, private fetch: Fetcher) {
    const orig = rl._ttyWrite?.bind(rl);
    if (!orig) return; // not a terminal readline: nothing to hook
    rl._ttyWrite = (s, key) => {
      if (this.internal || !this.enabled) { orig(s, key); return; }
      const k = key?.name;
      const m = this.menu;
      if (m && !key?.ctrl && !key?.meta) {
        if (k === "up" || k === "down") { this.menu = moveSelection(m, k === "up" ? -1 : 1); this.draw(); return; }
        if (k === "escape") { this.dismissed = `${m.trigger.start}:${m.trigger.query}`; this.close(); return; }
        if (k === "tab" || ((k === "return" || k === "enter") && !alreadyAccepted(this.rl.line, m))) { this.accept(m); return; }
        if (k === "return" || k === "enter") this.close();
      }
      orig(s, key);
      if (k !== "return" && k !== "enter") this.refresh();
    };
  }

  private refresh() {
    const t = findTrigger(this.rl.line, this.rl.cursor);
    if (!t || this.dismissed === `${t.start}:${t.query}`) { this.close(); return; }
    if (!t) return;
    const my = ++this.seq;
    void this.fetch(t.kind, t.query).then((items) => {
      if (my !== this.seq || !this.enabled) return; // a newer keystroke superseded this answer
      const keepIdx = this.menu && this.menu.trigger.kind === t.kind ? this.menu.items[this.menu.index]?.insertText : undefined;
      const m = openMenu(t, items);
      if (m && keepIdx) { const i = m.items.findIndex((x) => x.insertText === keepIdx); if (i > 0) m.index = i; }
      this.menu = m;
      this.draw();
    }, () => { if (my === this.seq && this.enabled) this.close(); });
  }

  private accept(m: MenuState) {
    const { line, cursor } = applySelection(this.rl.line, m);
    this.close();
    this.internal = true;
    try {
      this.rl.write(null, { ctrl: true, name: "e" });
      this.rl.write(null, { ctrl: true, name: "u" });
      this.rl.write(line);
      for (let i = line.length; i > cursor; i--) this.rl.write(null, { name: "left" });
    } finally { this.internal = false; }
    this.dismissed = undefined;
    this.refresh(); // a directory keeps drilling; a finished file simply finds no trigger
  }

  private draw() {
    this.erase();
    const m = this.menu;
    if (!m || this.rl.getCursorPos().rows > 0) return; // wrapped input: skip the menu rather than corrupt the display
    const { cols } = this.rl.getCursorPos();
    const lines = renderMenu(m, this.out.columns ?? 80);
    if (!lines.length) return;
    this.out.write(`\n\r${ESC}[J${lines.join("\n\r")}${ESC}[${lines.length}A${ESC}[${cols + 1}G`);
    this.drawn = lines.length;
  }

  private erase() {
    if (!this.drawn) return;
    const { cols } = this.rl.getCursorPos();
    this.out.write(`${ESC}[1B\r${ESC}[J${ESC}[1A${ESC}[${cols + 1}G`);
    this.drawn = 0;
  }

  close() {
    this.seq++;
    this.menu = undefined;
    this.erase();
  }

  /** Called by the host when the prompt is not the main one (a y/N question, a running turn): hide and stop reacting. */
  setEnabled(on: boolean) { this.enabled = on; if (!on) { this.dismissed = undefined; this.close(); } }
}
