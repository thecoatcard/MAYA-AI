/** Per-user memories (memory.list/add/update/delete). Pure helpers, unit tested. */
export interface Memory { id: string; text: string; createdAt: number | string; source: "user" | "agent" | string; tags?: string[] }
export const MAX_TEXT = 2000;
export const MAX_TAGS = 5;
export const MAX_TAG_LEN = 30;

/** "work, Email  ,work" -> ["work","email"]: trimmed, lower-cased, de-duplicated, capped. */
export function parseTags(input: string): string[] {
  const out: string[] = [];
  for (const raw of input.split(/[,\n]/)) {
    const t = raw.trim().replace(/^#/, "").toLowerCase().slice(0, MAX_TAG_LEN);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}
export const tagsToInput = (tags?: string[]) => (tags ?? []).join(", ");

const ts = (v: number | string) => (typeof v === "number" ? v : Date.parse(v) || 0);
export const sortMemories = (l: Memory[]) => [...l].sort((a, b) => ts(b.createdAt) - ts(a.createdAt));
export const sourceLabel = (s: string) => (s === "user" ? "You" : "Assistant");

export function filterMemories(list: Memory[], q: string): Memory[] {
  const s = q.trim().toLowerCase();
  return s ? list.filter((m) => m.text.toLowerCase().includes(s) || (m.tags ?? []).some((t) => t.includes(s))) : list;
}

/** Client-side guard; the backend remains the authority (it also refuses secret-looking text). */
export function validateMemory(text: string): string | null {
  const t = text.trim();
  if (!t) return "Write something to remember.";
  if (t.length > MAX_TEXT) return `Keep it under ${MAX_TEXT} characters.`;
  return null;
}

export const addMemory = (l: Memory[], m: Memory): Memory[] => (l.some((x) => x.id === m.id) ? l : [m, ...l]);
export const replaceMemory = (l: Memory[], id: string, m: Memory): Memory[] => l.map((x) => (x.id === id ? m : x));
export const removeMemory = (l: Memory[], id: string): Memory[] => l.filter((x) => x.id !== id);
