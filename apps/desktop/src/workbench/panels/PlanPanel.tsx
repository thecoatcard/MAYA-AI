import { useState } from "react";
import { Markdown } from "../../lib/markdown.js";
import { DECISION_LABEL, MAX_FEEDBACK, canRevise, type PlanEntry } from "../../hooks/usePlans.js";
import { isDone, todoCounts } from "../../lib/todos.js";
import { TodoList } from "../../components/TodoPanel.js";
import { ListIcon, SpinnerIcon } from "../../components/Icons.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

export function usePlanBadge(): PanelBadge | null {
  const { chat } = useApp();
  if (chat.pendingPlan) return { count: 1, tone: "warn", label: "A plan needs your approval" };
  const left = chat.todos.filter((t) => !isDone(t.status)).length;
  return left ? { count: left, tone: "accent", label: `${left} to-do${left === 1 ? "" : "s"} left` } : null;
}

function PendingPlan({ entry }: { entry: PlanEntry }) {
  const { chat } = useApp();
  const [revising, setRevising] = useState(false);
  const [text, setText] = useState("");
  const { sending, error, req } = entry;
  return (
    <section className="pl-plan pending" aria-label="Plan for your approval">
      <p className="pl-state"><ListIcon size={14} /> Waiting for your approval. Nothing has been changed yet.</p>
      <div className="pl-body" tabIndex={0} aria-label="Proposed plan"><Markdown text={req.plan} /></div>
      {revising && (
        <div className="pl-revise">
          <label htmlFor="pl-fb" className="pl-label">What should change?</label>
          <textarea id="pl-fb" className="q-text-in" rows={3} maxLength={MAX_FEEDBACK} value={text} disabled={sending} data-autofocus
            placeholder="For example: skip the refactor and only fix the failing test" onChange={(e) => setText(e.target.value)} />
          <div className="pl-actions">
            <button type="button" className="btn primary small" disabled={!canRevise(text) || sending} onClick={() => chat.replyPlan(req.id, "revise", text)}>Send feedback</button>
            <button type="button" className="btn small" disabled={sending} onClick={() => setRevising(false)}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p className="q-error" role="alert">Could not send: {error}</p>}
      <div className="pl-actions" role="group" aria-label="Plan decision">
        <button type="button" className="btn primary small" disabled={sending} onClick={() => chat.replyPlan(req.id, "approve-auto-edit")} title="Approve and switch to Auto-edit so file edits run without asking">Approve (auto-edit)</button>
        <button type="button" className="btn small" disabled={sending} onClick={() => chat.replyPlan(req.id, "approve-manual")} title="Approve and keep asking before every edit and command">Approve (manual)</button>
        <button type="button" className="btn small" disabled={sending} aria-expanded={revising} onClick={() => setRevising((v) => !v)}>Revise</button>
        <button type="button" className="btn small plan-reject" disabled={sending} onClick={() => chat.replyPlan(req.id, "reject")}>Reject</button>
        {sending && <span className="q-sending" role="status"><SpinnerIcon size={14} className="spin" /> Sending…</span>}
      </div>
    </section>
  );
}

/** The current to-do list and the pending (or last) plan, so the chat itself stays lighter. Approving here and in the chat are the same action. */
export function PlanPanel() {
  const { chat } = useApp();
  const pending = chat.pendingPlan;
  const last = [...chat.plans.entries].reverse().find((e) => e.status !== "pending");
  const counts = todoCounts(chat.todos);
  return (
    <div className="pn" data-testid="plan-panel">
      <div className="pn-scroll pn-pad">
        <section aria-label="Progress">
          <h4 className="pn-h">Progress{chat.todos.length ? <span className="muted"> {counts.done}/{counts.total}</span> : null}</h4>
          {chat.todos.length ? <TodoList todos={chat.todos} /> : <p className="pn-dim">No to-do list yet. The assistant keeps one while it works on a larger request.</p>}
        </section>
        <section aria-label="Plan">
          <h4 className="pn-h">Plan</h4>
          {pending ? <PendingPlan key={pending.req.id} entry={pending} />
            : last ? (
              <div className="pl-plan">
                <p className="pl-state">{last.status === "cancelled" ? "This plan was cancelled." : last.decision ? DECISION_LABEL[last.decision] : "Plan answered."}</p>
                <div className="pl-body" tabIndex={0} aria-label="Last plan"><Markdown text={last.req.plan} /></div>
              </div>
            )
            : <p className="pn-dim">No plan yet. In Plan mode the assistant explores read-only, then proposes a plan here and in the chat.</p>}
        </section>
      </div>
    </div>
  );
}
