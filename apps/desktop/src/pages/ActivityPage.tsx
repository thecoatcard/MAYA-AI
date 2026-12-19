import { useState } from "react";
import { ActivityIcon } from "../components/Icons.js";
import { PageToolbar } from "../components/PageToolbar.js";
import { RefreshButton } from "../components/PageShell.js";
import { useEvent, useRequest } from "../hooks/useTransport.js";
import { timeAgo } from "../lib/format.js";
import type { ActivityItem } from "../lib/types.js";
import { useViewState } from "../workbench/views/parts.js";
import { EmptyState, Segmented, Skeleton, Table, Tag } from "../ui/index.js";

const KIND_LABEL: Record<ActivityItem["kind"], string> = { tool: "Tool", task: "Task", voice: "Voice", error: "Error" };
const FILTERS = ["all", "tool", "task", "voice", "error"] as const;
type ActivityFilter = typeof FILTERS[number];

export function activityRefreshNotice(hasHistory: boolean, loading: boolean, failed: boolean) {
  return hasHistory && !loading && failed ? "Could not refresh activity. Showing the last available results." : null;
}

export function mergeActivity(snapshot: ActivityItem[], live: ActivityItem[]): ActivityItem[] {
  const key = (item: ActivityItem) => JSON.stringify([item.ts, item.kind, item.title, item.status]);
  const remaining = new Map<string, number>();
  for (const item of snapshot) { const id = key(item); remaining.set(id, (remaining.get(id) ?? 0) + 1); }
  const extra = live.filter(item => {
    const id = key(item), count = remaining.get(id) ?? 0;
    if (count === 0) return true;
    remaining.set(id, count - 1);
    return false;
  });
  const stamp = (item: ActivityItem) => (typeof item.ts === "number" ? item.ts : Date.parse(item.ts)) || 0;
  return [...extra, ...snapshot].sort((a, b) => stamp(b) - stamp(a)).slice(0, 500);
}

export function ActivityPage() {
  const r = useRequest<ActivityItem[]>("activity.list");
  const [kind, setKind] = useViewState<ActivityFilter>("activity", "kind", "all", true);
  const [live, setLive] = useState<ActivityItem[]>([]);
  useEvent("activity", (d) => { if (d?.item) setLive((p) => [d.item, ...p].slice(0, 500)); });
  const data = r.data || live.length ? mergeActivity(r.data ?? [], live) : undefined;
  const stale = activityRefreshNotice(data !== undefined, r.loading, Boolean(r.error));
  const shown = data && kind !== "all" ? data.filter((a) => a.kind === kind) : data;
  return (
    <section className="page" aria-label="Activity">
      <PageToolbar title="Activity" actions={<><Segmented label="Filter activity" value={kind} onChange={setKind} mode="pressed" size="sm" items={FILTERS.map((k) => ({ id: k, label: k === "all" ? "All" : KIND_LABEL[k] }))} /><RefreshButton onClick={r.reload} /></>} />
      <div className="page-body">
        <p className="muted small">A timeline of tool calls, tasks and voice sessions.</p>
        {stale && <p className="inline-err" role="alert">{stale}</p>}
        {!data && r.loading && <Skeleton lines={5} label="Loading activity" />}
        {!data && !r.loading && (r.unsupported
          ? <EmptyState icon={<ActivityIcon size={20} />} title="Activity is unavailable" text="This backend version does not provide activity history." />
          : <p className="inline-err" role="alert">Could not load activity: {r.error}</p>)}
        {data && shown && (shown.length === 0
          ? <EmptyState icon={<ActivityIcon size={20} />} title={data.length === 0 ? "No activity yet" : "No matching events"} text={data.length === 0 ? "Tool calls, tasks and voice sessions will appear here as you work." : "Choose another activity type to see more."} />
          : <Table caption="Activity history" className="activity-table"><thead><tr><th scope="col">Time</th><th scope="col">Type</th><th scope="col">Activity</th><th scope="col">Status</th></tr></thead><tbody>
            {shown.map((a, i) => <tr key={`${a.ts}-${i}`}><td>{timeAgo(a.ts)}</td><td><Tag tone={a.kind === "error" ? "bad" : a.kind === "task" ? "ok" : a.kind === "voice" ? "warn" : "neutral"}>{KIND_LABEL[a.kind] ?? a.kind}</Tag></td><td className="activity-title">{a.title}</td><td>{a.status ?? ""}</td></tr>)}
          </tbody></Table>)}
      </div>
    </section>
  );
}
