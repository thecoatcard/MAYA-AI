/** Date grouping for the conversation history: Today / Yesterday / Previous 7 days / Older (local calendar days). Pure. */
export type DateGroupId = "today" | "yesterday" | "week" | "older";
export const DATE_GROUP_LABEL: Record<DateGroupId, string> = { today: "Today", yesterday: "Yesterday", week: "Previous 7 days", older: "Older" };
const ORDER: DateGroupId[] = ["today", "yesterday", "week", "older"];

export const toMs = (v?: number | string | null): number => (typeof v === "number" ? v : v ? Date.parse(v) || 0 : 0);
const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** Which bucket a timestamp falls in, by calendar day (not by 24 h windows). Unknown / 0 timestamps are "older". */
export function dateGroupOf(ts: number, now = Date.now()): DateGroupId {
  if (!ts) return "older";
  const today = startOfDay(now);
  const day = startOfDay(ts);
  if (day >= today) return "today"; // future timestamps (clock skew) count as today
  const diffDays = Math.round((today - day) / 86_400_000);
  if (diffDays <= 1) return "yesterday";
  if (diffDays <= 7) return "week";
  return "older";
}

export interface DateGroup<T> { id: DateGroupId; label: string; items: T[] }

/** Group items (newest first inside each group, stable) in Today -> Older order. Empty groups are omitted. */
export function groupByDate<T>(items: readonly T[], getTs: (t: T) => number | string | undefined, now = Date.now()): DateGroup<T>[] {
  const buckets: Record<DateGroupId, { it: T; ts: number }[]> = { today: [], yesterday: [], week: [], older: [] };
  for (const it of items) { const ts = toMs(getTs(it)); buckets[dateGroupOf(ts, now)].push({ it, ts }); }
  return ORDER.filter((id) => buckets[id].length).map((id) => ({ id, label: DATE_GROUP_LABEL[id], items: buckets[id].sort((a, b) => b.ts - a.ts).map((x) => x.it) }));
}
