import type { ActivityId } from "./schema.js";

export interface ActivityBadge { count: number; warn?: boolean; label: string }
export type ActivityBadges = Partial<Record<ActivityId, ActivityBadge>>;

/** Count pills for the activity bar. Needs-input wins over running (and turns the pill into a warning). */
export function activityBadges(c: { tasksRunning: number; tasksNeedInput: number }): ActivityBadges {
  const needs = Math.max(0, Math.floor(c.tasksNeedInput)), run = Math.max(0, Math.floor(c.tasksRunning));
  const count = needs || run;
  return count ? { tasks: { count, warn: needs > 0, label: needs ? `${needs} need input` : `${run} running` } } : {};
}
