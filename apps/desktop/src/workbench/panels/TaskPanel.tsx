import { Suspense, lazy, useEffect } from "react";
import { intents, useIntents } from "../../lib/sidebar/intents.js";
import { needsInputCount, sortTasks } from "../../lib/tasks.js";
import { prefsStore, usePrefs } from "../../lib/workbench/prefs.js";
import { revealPanel, isNarrow } from "../../lib/workbench/bus.js";
import { Skeleton } from "../../ui/index.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";
import { useWorkbench } from "../useWorkbench.js";
import { InspectorEmpty, InspectorHeading } from "./InspectorParts.js";

// The Tasks page is a lazy chunk; its detail component is shared with this panel.
const TaskDetail = lazy(() => import("../../pages/TasksPage.js").then((m) => ({ default: m.TaskDetail })));

export function useTaskBadge(): PanelBadge | null {
  const { taskStore, taskInbox } = useApp();
  const n = Math.max(needsInputCount(taskStore.tasks), Object.keys(taskInbox.counts).length);
  return n ? { count: n, tone: "warn", label: n + (n === 1 ? " needs" : " need") + " your input" } : null;
}

/** Opens the Task tab when the user selects a task, if "Show selected task here" is on. Mounted once by the shell. */
export function useFollowTaskSelection() {
  const { selTask } = useIntents();
  const { followTask } = usePrefs();
  useEffect(() => { if (followTask && selTask && !isNarrow()) revealPanel("rightPanel", "task"); }, [followTask, selTask]);
}

export function TaskPanel() {
  const { taskStore, taskInbox, mode } = useApp();
  const { selTask } = useIntents();
  const { followTask } = usePrefs();
  const wb = useWorkbench();
  const tasks = sortTasks(taskStore.tasks);
  const selected = tasks.find((task) => task.id === selTask);
  const browse = () => wb.navigate("tasks");
  const create = () => { intents.focusTaskComposer(); browse(); };

  return <div className="pn pn-task" data-testid="task-panel">
    <div className="pn-scroll pn-pad inspector-body">
      <InspectorHeading scope="Background work" title="Task inspector"
        meta="Track a selected background task. The Plan tab tracks the current chat instead." />
      <div className="inspector-card inspector-controls">
        <label className="pn-sel-label">Selected task
          <select className="pn-select" value={selected?.id ?? ""} aria-label="Task to show" onChange={(event) => intents.setSelTask(event.target.value || null)} disabled={!tasks.length}>
            <option value="">{tasks.length ? "Choose a task" : "No tasks"}</option>
            {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
          </select>
        </label>
        <div className="inspector-actions">
          <label className="pn-check" title="Open this tab automatically when you select a task elsewhere">
            <input type="checkbox" checked={followTask} onChange={(event) => prefsStore.set({ followTask: event.target.checked })} /> Follow selection
          </label>
          {selected && <button type="button" className="btn small ghost" onClick={browse}>Open Tasks</button>}
        </div>
      </div>
      {selected ? <Suspense fallback={<Skeleton lines={2} label="Loading task details" />}>
        <TaskDetail key={selected.id} t={selected} store={taskStore} inbox={taskInbox} mode={mode.mode} onClose={() => intents.setSelTask(null)} inspector />
      </Suspense> : !taskStore.loaded ? <Skeleton lines={2} label="Loading tasks" />
        : !taskStore.available ? <InspectorEmpty title="Task tracking unavailable">This backend does not support background tasks.</InspectorEmpty>
        : tasks.length ? <InspectorEmpty title="Choose a task"
          action={<button type="button" className="btn small" onClick={browse}>Browse Tasks</button>}>Select a task above to see its plan, recorded steps, and requests for your input.</InspectorEmpty>
        : <InspectorEmpty title="No background tasks yet"
          action={<button type="button" className="btn small" onClick={create}>Create a task</button>}>Start a task here or choose Run as task in chat. Its own progress will show separately from the conversation.</InspectorEmpty>}
    </div>
  </div>;
}
