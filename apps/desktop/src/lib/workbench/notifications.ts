/** Pure notification list behind the status bar bell (recent notices, unread count, clear). Unit tested. */
export type NoteTone = "info" | "ok" | "warn" | "error";
export interface Note { id: string; text: string; tone: NoteTone; ts: number; read: boolean; /** identical text repeated within the dedupe window */ count: number }
export interface NotesState { items: Note[] }
export const EMPTY_NOTES: NotesState = { items: [] };
export const MAX_NOTES = 50;
export const DEDUPE_MS = 2000;

export type NoteCmd = { type: "add"; note: Omit<Note, "read" | "count"> } | { type: "read" } | { type: "clear" } | { type: "remove"; id: string };

/** Newest first. */
export function reduceNotes(s: NotesState, c: NoteCmd): NotesState {
  switch (c.type) {
    case "clear": return s.items.length ? EMPTY_NOTES : s;
    case "read": return s.items.some((n) => !n.read) ? { items: s.items.map((n) => (n.read ? n : { ...n, read: true })) } : s;
    case "remove": return s.items.some((n) => n.id === c.id) ? { items: s.items.filter((n) => n.id !== c.id) } : s;
    case "add": {
      const top = s.items[0];
      if (top && top.text === c.note.text && top.tone === c.note.tone && c.note.ts - top.ts < DEDUPE_MS) return { items: [{ ...top, ts: c.note.ts, count: top.count + 1, read: false }, ...s.items.slice(1)] };
      if (s.items.some((n) => n.id === c.note.id)) return s;
      return { items: [{ ...c.note, read: false, count: 1 }, ...s.items].slice(0, MAX_NOTES) };
    }
  }
}
export const unreadCount = (s: NotesState) => s.items.reduce((n, x) => n + (x.read ? 0 : 1), 0);
/** Highest tone among unread notes (drives the bell colour). */
export function unreadTone(s: NotesState): NoteTone | null {
  const rank: Record<NoteTone, number> = { info: 0, ok: 1, warn: 2, error: 3 };
  let best: NoteTone | null = null;
  for (const n of s.items) if (!n.read && (best === null || rank[n.tone] > rank[best])) best = n.tone;
  return best;
}
