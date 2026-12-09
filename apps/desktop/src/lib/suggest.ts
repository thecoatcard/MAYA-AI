import type { Range, TriggerCtx } from "./mentions.js";

/** Pure state for the `@` / `/` suggestion popup: reducer, grouping, match highlighting, placement. */
export type MentionKind = "file" | "dir" | "agent" | "mcp";
export interface MentionItem { kind: MentionKind; label: string; insertText: string; detail?: string; score: number }
export type CommandKind = "builtin" | "skill" | "command" | "agent";
export interface CommandItem { kind: CommandKind; name: string; description: string; argumentHint?: string; source: string; insertText: string; score: number }
export type Item = MentionItem | CommandItem;
export type MenuKind = "mention" | "slash";
export const isCommand = (i: Item): i is CommandItem => "name" in i;

export interface SuggestState {
  menu: MenuKind | null; query: string; range: Range | null; quoted: boolean;
  items: Item[]; capped: boolean; selected: number; loading: boolean; loaded: boolean;
  /** Bumped on every query change; a response must carry the current value or it is dropped. */
  seq: number;
  /** Esc: the same trigger (menu + start offset) stays closed until the context changes. */
  dismissed: { menu: MenuKind; start: number } | null;
}
export const SUGGEST_IDLE: SuggestState = { menu: null, query: "", range: null, quoted: false, items: [], capped: false, selected: 0, loading: false, loaded: false, seq: 0, dismissed: null };

export type SuggestAction =
  | { type: "context"; ctx: TriggerCtx | null }
  | { type: "response"; seq: number; items: Item[]; capped?: boolean }
  | { type: "failed"; seq: number }
  | { type: "move"; delta: number }
  | { type: "hover"; index: number }
  | { type: "dismiss" };

const menuOf = (c: TriggerCtx): MenuKind => (c.kind === "mention" ? "mention" : "slash");

export function suggestReducer(s: SuggestState, a: SuggestAction): SuggestState {
  switch (a.type) {
    case "context": {
      const c = a.ctx;
      if (!c) return s.menu === null && s.dismissed === null ? s : { ...SUGGEST_IDLE, seq: s.seq };
      const menu = menuOf(c);
      if (s.dismissed && s.dismissed.menu === menu && s.dismissed.start === c.range.start) return s.menu === null ? s : { ...SUGGEST_IDLE, seq: s.seq, dismissed: s.dismissed };
      const quoted = c.kind === "mention" && c.quoted;
      if (s.menu === menu && s.range?.start === c.range.start) {
        if (s.query === c.query) return s.range.end === c.range.end && s.quoted === quoted ? s : { ...s, range: c.range, quoted };
        // Query changed: keep the previous rows while the new ones load.
        return { ...s, query: c.query, range: c.range, quoted, selected: 0, loading: true, seq: s.seq + 1 };
      }
      return { ...SUGGEST_IDLE, menu, query: c.query, range: c.range, quoted, loading: true, seq: s.seq + 1 };
    }
    case "response": {
      if (s.menu === null || a.seq !== s.seq) return s; // stale or closed
      const items = orderItems(s.menu, a.items);
      return { ...s, items, capped: !!a.capped, loading: false, loaded: true, selected: 0 };
    }
    case "failed": return s.menu === null || a.seq !== s.seq ? s : { ...s, loading: false, loaded: true };
    case "move": {
      const n = s.items.length;
      if (s.menu === null || n === 0) return s;
      return { ...s, selected: (((s.selected + a.delta) % n) + n) % n };
    }
    case "hover": return s.menu === null || a.index < 0 || a.index >= s.items.length || a.index === s.selected ? s : { ...s, selected: a.index };
    case "dismiss": return s.menu === null ? s : { ...SUGGEST_IDLE, seq: s.seq, dismissed: { menu: s.menu, start: s.range?.start ?? 0 } };
  }
}

export const selectedItem = (s: SuggestState): Item | undefined => (s.menu ? s.items[s.selected] : undefined);

/* ---------- grouping ---------- */
const MENTION_LABEL: Record<MentionKind, string> = { file: "Files", dir: "Folders", agent: "Agents", mcp: "MCP resources" };

/** Namespace of a custom command (`frontend:component` -> `frontend`). */
export const namespaceOf = (name: string): string => (name.includes(":") ? name.slice(0, name.indexOf(":")) : "");

export function groupKey(menu: MenuKind, i: Item): { key: string; label: string } {
  if (menu === "mention") { const k = (i as MentionItem).kind; return { key: k, label: MENTION_LABEL[k] ?? "Other" }; }
  const c = i as CommandItem;
  if (c.kind === "builtin") return { key: "builtin", label: "Built-in" };
  if (c.kind === "skill") return { key: "skill", label: "Skills" };
  if (c.kind === "agent") return { key: "agent", label: "Agents" };
  const ns = namespaceOf(c.name);
  return ns ? { key: `ns:${ns}`, label: `${ns} commands` } : { key: "command", label: "Commands" };
}

/** Stable regroup: groups ordered by first appearance, items keep their backend order inside a group. */
export function orderItems(menu: MenuKind, items: Item[]): Item[] {
  const order: string[] = []; const by = new Map<string, Item[]>();
  for (const i of items) {
    const k = groupKey(menu, i).key;
    if (!by.has(k)) { by.set(k, []); order.push(k); }
    by.get(k)!.push(i);
  }
  return order.flatMap((k) => by.get(k)!);
}

export type MenuRow = { type: "header"; key: string; label: string } | { type: "item"; item: Item; index: number };
/** Rows for rendering, with headers between groups. `items` must already be ordered. */
export function menuRows(menu: MenuKind, items: Item[]): MenuRow[] {
  const rows: MenuRow[] = []; let last = "";
  items.forEach((item, index) => {
    const g = groupKey(menu, item);
    if (g.key !== last) { rows.push({ type: "header", key: g.key, label: g.label }); last = g.key; }
    rows.push({ type: "item", item, index });
  });
  return rows;
}

/* ---------- highlighting ---------- */
/** Character positions in `text` matched by `query` (substring first, then subsequence in the file name, then anywhere). */
export function matchPositions(text: string, query: string): number[] {
  const q = query.toLowerCase().replace(/^["@]+/, "");
  if (!q) return [];
  const t = text.toLowerCase();
  const sub = t.lastIndexOf(q);
  if (sub !== -1) return Array.from({ length: q.length }, (_, i) => sub + i);
  const seq = (from: number): number[] => {
    const pos: number[] = []; let j = from;
    for (const ch of q) { const k = t.indexOf(ch, j); if (k === -1) return []; pos.push(k); j = k + 1; }
    return pos;
  };
  const base = t.replace(/\/$/, "").lastIndexOf("/") + 1;
  return seq(base).length ? seq(base) : seq(0);
}

export interface Seg { text: string; hit: boolean }
export function highlight(text: string, positions: number[]): Seg[] {
  if (!positions.length) return [{ text, hit: false }];
  const set = new Set(positions); const out: Seg[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i); const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i]; else out.push({ text: text[i]!, hit });
  }
  return out;
}

/** File name and directory parts of a mention label (`src/a/b.ts` -> `b.ts`, `src/a/`; dirs keep their trailing slash). */
export function splitLabel(label: string): { name: string; dir: string } {
  const trimmed = label.endsWith("/") ? label.slice(0, -1) : label;
  const i = trimmed.lastIndexOf("/");
  return { name: label.slice(i + 1), dir: label.slice(0, i + 1) };
}

/* ---------- placement ---------- */
export interface Anchor { left: number; top: number; bottom: number }
export interface Placement { left: number; top: number; maxHeight: number; flipped: boolean }

/** Keep the popup inside the viewport: above the caret by default, below when there is not enough room above. */
export function placeMenu(anchor: Anchor, size: { width: number; height: number }, view: { width: number; height: number }, gap = 6, margin = 8): Placement {
  const above = anchor.top - gap - margin;
  const below = view.height - anchor.bottom - gap - margin;
  const flipped = size.height > above && below > above;
  const room = flipped ? below : above;
  const h = Math.min(size.height, Math.max(room, 0));
  const top = flipped ? anchor.bottom + gap : anchor.top - gap - h;
  const left = Math.max(margin, Math.min(anchor.left, view.width - size.width - margin));
  return { left, top: Math.max(margin, top), maxHeight: Math.max(room, 0), flipped };
}
