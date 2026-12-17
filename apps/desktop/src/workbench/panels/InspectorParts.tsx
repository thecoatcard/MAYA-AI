import { useId, type ReactNode } from "react";
import type { PlanEntry } from "../../hooks/usePlans.js";
import { isActive, isDone, todoCounts } from "../../lib/todos.js";
import type { Todo } from "../../lib/types.js";
import { CheckCircleIcon, ListIcon, SpinnerIcon } from "../../components/Icons.js";
import { fmtClock } from "../../lib/message.js";

export function InspectorHeading({ scope, title, meta }: { scope: string; title: string; meta?: string }) {
  return <header className="inspector-heading">
    <p className="inspector-scope">{scope}</p>
    <h3 title={title}>{title}</h3>
    {meta && <p className="pn-dim">{meta}</p>}
  </header>;
}

export function InspectorEmpty({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  const id = useId();
  return <section className="inspector-card inspector-empty" aria-labelledby={id}>
    <h4 className="pn-empty" id={id}>{title}</h4><p className="pn-dim">{children}</p>
    {action}
  </section>;
}

export function InspectorChecklist({ todos, terminal = false, label }: { todos: Todo[]; terminal?: boolean; label: string }) {
  const { done, total } = todoCounts(todos);
  if (!total) return null;
  return <>
    <div className="inspector-progress">
      <p className="pn-dim">{done} of {total} complete</p>
      <progress aria-label={label} max={total} value={done} />
    </div>
    <ol className="todos inspector-todos">
      {todos.map((todo, i) => {
        const checked = isDone(todo.status);
        const active = !terminal && isActive(todo.status);
        const status = checked ? "Done" : active ? "In progress" : terminal ? "Not completed" : "Pending";
        return <li key={i} data-state={checked ? "done" : active ? "active" : "pending"}>
          <span aria-hidden="true">{checked ? <CheckCircleIcon size={15} /> : active ? <SpinnerIcon size={15} className="spin" /> : <span className="todo-dot" />}</span>
          <span>{todo.content}</span><span className="inspector-row-state">{status}</span>
        </li>;
      })}
    </ol>
  </>;
}

export function planEntryLabel(entry: PlanEntry) {
  if (entry.status === "pending") return "Awaiting approval";
  if (entry.status === "cancelled") return entry.outcome === "expired" ? "Timed out" : "Cancelled";

  switch (entry.decision) {
    case "approve-auto-edit": return "Approved · Auto-edit";
    case "approve-manual": return "Approved · Manual";
    case "revise": return "Changes requested";
    case "reject": return "Rejected";
    default: return "Decision recorded";
  }
}

export function InspectorPlanTrace({ entries, onOpenTurn, hasTurn }: { entries: readonly PlanEntry[]; onOpenTurn?: (turnId: string) => void; hasTurn?: (turnId: string) => boolean }) {
  const titleId = useId();
  if (!entries.length) return null;
  const rows = (list: readonly PlanEntry[], offset: number) => list.map((entry, i) => {
    const turnId = entry.req.turnId;
    const timing = entry.resolvedAt ?? entry.req.requestedAt;
    return <li key={entry.req.id} className="inspector-trace-row">
      <ListIcon size={15} />
      <div><strong>Proposal {offset + i + 1}</strong><span className="pn-dim">{planEntryLabel(entry)}{timing !== undefined && Math.abs(timing) <= 8.64e15 && <> · <time dateTime={new Date(timing).toISOString()}>{fmtClock(timing)}</time></>}</span></div>
      {turnId && onOpenTurn && (!hasTurn || hasTurn(turnId)) && <button type="button" className="btn small ghost" onClick={() => onOpenTurn(turnId)}>View turn</button>}
    </li>;
  });
  const split = Math.max(0, entries.length - 3);
  return <section className="inspector-card" aria-labelledby={titleId}>
    <h4 id={titleId}>Plan history</h4>
    {split > 0 && <details className="inspector-older"><summary>Earlier proposals ({split})</summary><ol className="inspector-trace">{rows(entries.slice(0, split), 0)}</ol></details>}
    <ol className="inspector-trace" start={split + 1}>{rows(entries.slice(split), split)}</ol>
  </section>;
}
