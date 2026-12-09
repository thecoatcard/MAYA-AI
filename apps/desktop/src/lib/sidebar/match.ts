/** Search helpers for side bar lists: case-insensitive filtering and highlight segmentation. Pure. */
const norm = (s: string) => s.toLowerCase();

/** Non-overlapping, sorted [start, end) ranges of every query word found in `text`. Empty query -> no ranges. */
export function matchRanges(text: string, query: string): [number, number][] {
  const words = [...new Set(norm(query).split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return [];
  const t = norm(text);
  const raw: [number, number][] = [];
  for (const w of words) { let i = t.indexOf(w); while (i >= 0) { raw.push([i, i + w.length]); i = t.indexOf(w, i + w.length); } }
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out: [number, number][] = [];
  for (const r of raw) { const last = out[out.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push([r[0], r[1]]); }
  return out;
}

export interface Part { text: string; hit: boolean }
/** Split `text` into alternating plain / highlighted parts. Always re-joins to the original text. */
export function highlightParts(text: string, query: string): Part[] {
  const ranges = matchRanges(text, query);
  if (!ranges.length) return [{ text, hit: false }];
  const parts: Part[] = [];
  let at = 0;
  for (const [s, e] of ranges) { if (s > at) parts.push({ text: text.slice(at, s), hit: false }); parts.push({ text: text.slice(s, e), hit: true }); at = e; }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/** Every query word must appear in at least one of the fields. */
export function matchesAll(query: string, ...fields: (string | undefined)[]): boolean {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fields.map((f) => norm(f ?? "")).join("\n");
  return words.every((w) => hay.includes(w));
}
export function filterByQuery<T>(items: readonly T[], query: string, text: (t: T) => (string | undefined)[]): T[] {
  return query.trim() ? items.filter((i) => matchesAll(query, ...text(i))) : [...items];
}
