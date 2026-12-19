import { useState } from "react";
import type { Todo } from "../lib/types.js";
import { CheckCircleIcon, ChevronDown, ChevronRight, SpinnerIcon } from "./Icons.js";
import { isActive, isDone, todoCounts, todoActivityLabel, todoRowState, type TodoActivity } from "../lib/todos.js";
import { revealPanel } from "../lib/workbench/bus.js";

/** What the one-line progress row shows: counts, the current step (the active one, else the first open one) and whether everything is done. */
export function todoSummary(todos: Todo[]) {
  const { done, total } = todoCounts(todos);
  const current = todos.find((x) => isActive(x.status)) ?? todos.find((x) => !isDone(x.status));
  return { done, total, current, allDone: total > 0 && done === total };
}

export function TodoList({ todos, running = true }: { todos: Todo[]; running?: boolean }) {
  return (
    <ul className="todos">
      {todos.map((t, i) => {
        const { state, label } = todoRowState(t.status, running);
        return <li key={i} className={state === "pending" ? "" : state}>
          {state === "done" ? <CheckCircleIcon size={16} /> : state === "active" ? <SpinnerIcon size={16} className="spin" /> : <span className="todo-dot" />}
          <span>{t.content}</span><span className="sr-only">{label}</span>
        </li>;
      })}
    </ul>
  );
}

/**
 * Progress in the chat is one line: "Progress 2/5, current step". The full list lives in the right panel (Plan tab), so a click opens it.
 * Where that panel does not exist (narrow windows) the line expands in place instead.
 */
export function TodoPanel({ todos, inPanel, activity = "inactive" }: { todos: Todo[]; activity?: TodoActivity; /** the right panel with the Plan tab can be shown (false in narrow windows) */ inPanel: boolean }) {
  const [open, setOpen] = useState(false);
  if (!todos.length) return null;
  const { done, total, current, allDone } = todoSummary(todos);
  const running = activity === "active";
  const click = () => (inPanel ? revealPanel("rightPanel", "plan", { focus: true }) : setOpen((o) => !o));
  return (
    <section className="todo-panel" aria-label="Progress">
      <button type="button" className="todo-toggle" aria-expanded={inPanel ? undefined : open} title={inPanel ? "Show the to-do list in the right panel" : undefined} onClick={click}>
        {running && current && isActive(current.status) ? <SpinnerIcon size={14} className="spin" /> : allDone ? <CheckCircleIcon size={14} /> : inPanel || !open ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        <span className="todo-label">Progress</span>
        <span className="tnum" aria-live="polite">{done}/{total}</span>
        {running && current ? <span className="todo-now">{current.content}</span>
          : !allDone && <span className="todo-now">{todoActivityLabel[activity]}</span>}
      </button>
      {!inPanel && open && <TodoList todos={todos} running={running} />}
    </section>
  );
}
