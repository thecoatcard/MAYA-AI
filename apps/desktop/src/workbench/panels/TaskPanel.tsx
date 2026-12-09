import { Suspense, lazy, useEffect } from "react";
import { intents, useIntents } from "../../lib/sidebar/intents.js";
import { needsInputCount, sortTasks } from "../../lib/tasks.js";
import { prefsStore, usePrefs } from "../../lib/workbench/prefs.js";
import { revealPanel, isNarrow } from "../../lib/workbench/bus.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

// The Tasks page is a lazy chunk; its detail component is shared with this panel.
const TaskDetail = lazy(() => import("../../pages/TasksPage.js").then((m) => ({ default: m.TaskDetail })));

export function useTaskBadge(): PanelBadge | null {
  const { taskStore, taskInbox } = useApp();
  const n = Math.max(needsInputCount(taskStore.tasks), Object.keys(taskInbox.counts).length);
  return n ? { count: n, tone: "warn", label: `${n} need${n === 1 ? "s" : ""} your input` } : null;
}

/** Opens the Task tab when the user selects a task, if "Show selected task here" is on. Mounted once by the shell. */
export function useFollowTaskSelection() {
  const { selTask } = useIntents();
  const { followTask } = usePrefs();
  useEffect(() => { if (followTask && selTask && !isNarrow()) revealPanel("rightPanel", "task"); }, [followTask, selTask]);
}

/** The selected task's steps, output, result and approval cards: the Tasks page detail, in the right panel. */
export function TaskPanel() {
  const { taskStore, taskInbox, mode } = useApp();
  const { selTask } = useIntents();
  const { followTask } = usePrefs();
  const tasks = sortTasks(taskStore.tasks);
  const t = tasks.find((x) => x.id === selTask);
  return (
    <div className="pn pn-task" data-testid="task-panel">
      <div className="pn-toolbar">
        <label className="pn-sel-label">Task
          <select className="pn-select" value={t?.id ?? ""} aria-label="Task to show" onChange={(e) => intents.setSelTask(e.target.value || null)} disabled={!tasks.length}>
            <option value="">{tasks.length ? "Choose a task…" : "No tasks"}</option>
            {tasks.map((x) => <option key={x.id} value={x.id}>{x.title.slice(0, 50)}</option>)}
          </select>
        </label>
        <span className="grow" />
        <label className="pn-check" title="When you select a task in the side bar or on the Tasks page, show it here">
          <input type="checkbox" checked={followTask} onChange={(e) => prefsStore.set({ followTask: e.target.checked })} /> Follow selection
        </label>
      </div>
      <div className="pn-scroll">
        {t
          ? <Suspense fallback={<p className="pn-empty" role="status">Loading…</p>}><TaskDetail t={t} store={taskStore} inbox={taskInbox} mode={mode.mode} onClose={() => intents.setSelTask(null)} /></Suspense>
          : <p className="pn-empty">{tasks.length ? "Select a task above, or in the Tasks side bar, to see its steps, output and approvals here." : taskStore.available ? "No tasks yet. Use Run as task in the chat or on the Tasks page." : "Tasks are not available in this backend version yet."}</p>}
      </div>
    </div>
  );
}
