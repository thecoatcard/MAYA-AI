import { ProgressGlyph } from "../../components/ProgressGlyph.js";
import { useMemo } from "react";
import { AlertIcon, CheckCircleIcon, CloseIcon, XCircleIcon } from "../../components/Icons.js";
import { useNow } from "../../hooks/useNow.js";
import { fmtDuration } from "../../lib/format.js";
import { STATUS_LABEL, STATUS_TONE, elapsedMs, isActive, type Task, type TaskStatus } from "../../lib/tasks.js";
import { filterByQuery } from "../../lib/sidebar/match.js";
import { TASK_FILTERS, groupTasks, matchesFilter, needsInput, taskCounts, type TaskFilter } from "../../lib/sidebar/tasksList.js";
import { intents, useIntents } from "../../lib/sidebar/intents.js";
import { taskModeLabel } from "../../lib/taskMode.js";
import { useApp } from "../appContext.js";
import { useWorkbench } from "../useWorkbench.js";
import { Chips, EmptyNote, Highlight, SearchBox, SkeletonRows, ViewChrome, VirtualList, useViewState, type VRow } from "./parts.js";

const VIEW = "tasks";
const TONE_VAR: Record<(typeof STATUS_TONE)[TaskStatus], string> = { dim: "var(--dim)", accent: "var(--accent)", warn: "var(--warn)", ok: "var(--ok)", bad: "var(--bad)" };

function StatusGlyph({ t, needs }: { t: Task; needs: boolean }) {
  const s: TaskStatus = needs ? "waiting-input" : t.status;
  const tone = TONE_VAR[STATUS_TONE[s]];
  const ic = s === "running" ? <ProgressGlyph /> : s === "done" ? <CheckCircleIcon size={14} /> : s === "failed" ? <XCircleIcon size={14} /> : s === "cancelled" ? <CloseIcon size={14} /> : s === "waiting-input" ? <AlertIcon size={14} /> : <span className="chip-dot" aria-hidden="true" />;
  return <span className="row-ic" style={{ color: tone }} role="img" aria-label={STATUS_LABEL[s]} title={STATUS_LABEL[s]}>{ic}</span>;
}

type Row = (VRow & { header: true; label: string; count: number }) | (VRow & { header?: false; t: Task; needs: boolean });

export function TasksSideBar() {
  const { taskStore, taskInbox } = useApp();
  const wb = useWorkbench();
  const { selTask } = useIntents();
  const [filter, setFilter] = useViewState<TaskFilter>(VIEW, "filter", "all", true);
  const [q, setQ] = useViewState(VIEW, "q", "");
  const pending = taskInbox.counts;
  const tasks = taskStore.tasks;
  const now = useNow(tasks.some((t) => isActive(t.status)));
  const counts = useMemo(() => taskCounts(tasks, pending), [tasks, pending]);
  const shown = useMemo(() => filterByQuery(tasks.filter((t) => matchesFilter(t, filter, pending)), q, (t) => [t.title, t.prompt]), [tasks, filter, pending, q]);
  const rows = useMemo<Row[]>(() => groupTasks(shown, pending).flatMap((g) => [
    { key: `h:${g.id}`, header: true as const, label: g.label, count: g.items.length },
    ...g.items.map((t) => ({ key: `t:${t.id}`, t, needs: needsInput(t, pending) })),
  ]), [shown, pending]);

  const open = (t: Task) => { wb.navigate("tasks"); intents.selectTask(t.id); };
  const loading = taskStore.available && !taskStore.loaded;
  return (
    <ViewChrome id={VIEW} title="Tasks" loading={loading}>
      <div className="sb-top">
        <Chips<TaskFilter> label="Filter tasks" value={filter} onChange={setFilter} items={TASK_FILTERS.map((f) => ({ ...f, count: counts[f.id], tone: f.id === "needs" ? "warn" : f.id === "failed" ? "bad" : f.id === "done" ? "ok" : undefined }))} />
        <SearchBox value={q} onChange={setQ} label="Search tasks" />
      </div>
      {!taskStore.available ? <EmptyNote>Tasks are not available in this backend version yet.</EmptyNote>
        : loading ? <SkeletonRows />
        : tasks.length === 0 && taskStore.listFailed ? <EmptyNote>Could not load tasks. Refresh from the Tasks page.</EmptyNote>
        : tasks.length === 0 ? <EmptyNote>No tasks yet. Describe a job and the assistant works on it in the background.</EmptyNote>
        : shown.length === 0 ? <EmptyNote>No tasks match this filter.</EmptyNote>
        : (
          <VirtualList<Row> viewId={VIEW} rows={rows} label="Tasks" selectedKey={selTask ? `t:${selTask}` : null}
            onActivate={(r) => { if (!r.header) open(r.t); }}
            renderRow={(r) => {
              if (r.header) return <><span className="vh-label">{r.label}</span><span className="vh-n">{r.count}</span></>;
              const { t, needs } = r;
              const ms = elapsedMs(t, now);
              return (
                <>
                  <StatusGlyph t={t} needs={needs} />
                  <span className="row-title" title={t.title}><Highlight text={t.title} query={q} /></span>
                  {t.mode && <span className="mode-chip sm" data-mode={t.mode} title={`Permission mode: ${taskModeLabel(t.mode)}`}>{taskModeLabel(t.mode)}</span>}
                  <span className="row-meta">{ms !== undefined ? fmtDuration(ms) : ""}</span>
                </>
              );
            }} />
        )}
    </ViewChrome>
  );
}
