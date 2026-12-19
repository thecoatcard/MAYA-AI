import { useId, useState } from "react";
import { Markdown } from "../../lib/markdown.js";
import { DECISION_LABEL, MAX_FEEDBACK, canRevise, type PlanEntry } from "../../hooks/usePlans.js";
import { isDone, todoActivityLabel } from "../../lib/todos.js";
import { scrollToChatTarget } from "../../lib/workbench/bus.js";
import { InspectorChecklist, InspectorEmpty, InspectorHeading, InspectorPlanTrace, planEntryLabel } from "./InspectorParts.js";
import { useWorkbench } from "../useWorkbench.js";
import { ListIcon, SpinnerIcon } from "../../components/Icons.js";
import type { PanelBadge } from "../registry.js";
import { useApp } from "../appContext.js";

export function usePlanBadge(): PanelBadge | null {
  const { chat } = useApp();
  if (chat.pendingPlan) return { count: 1, tone: "warn", label: "A plan needs your approval" };
  const left = chat.todos.filter((t) => !isDone(t.status)).length;
  return left && chat.todoActivity === "active" ? { count: left, tone: "accent", label: `${left} to-do${left === 1 ? "" : "s"} left` } : null;
}

function PendingPlan({ entry }: { entry: PlanEntry }) {
  const { chat } = useApp();
  const [revising, setRevising] = useState(false);
  const [text, setText] = useState("");
  const feedbackId = useId();
  const { sending, error, req } = entry;
  return (
    <section className="inspector-card pl-plan pending" aria-label="Plan for your approval">
      <h4>Plan proposal</h4>
      <p className="pl-state"><ListIcon size={14} /> Waiting for your decision. This plan has not been approved.</p>
      <div className="pl-body" tabIndex={0} aria-label="Proposed plan"><Markdown text={req.plan} /></div>
      {revising && (
        <div className="pl-revise">
          <label htmlFor={feedbackId} className="pl-label">What should change?</label>
          <textarea id={feedbackId} className="q-text-in" rows={3} maxLength={MAX_FEEDBACK} value={text} disabled={sending} data-autofocus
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

/** The live plan and progress for the current conversation, not the selected background task. */
export function PlanPanel() {
  const { chat } = useApp();
  const wb = useWorkbench();
  const pending = chat.pendingPlan;
  const entries = chat.plans.entries;
  const last = [...entries].reverse().find((entry) => entry.status !== "pending");
  const jump = (turnId: string) => { wb.navigate("chat"); scrollToChatTarget({ kind: "chat", turnId }); };

  return <div className="pn" data-testid="plan-panel">
    <div className="pn-scroll pn-pad inspector-body">
      <InspectorHeading scope="Current conversation" title={chat.title}
        meta="Plan proposals and progress reported in this chat. Background tasks have a separate trace." />
      {pending && <PendingPlan key={pending.req.id} entry={pending} />}
      {chat.todos.length > 0 && <section className="inspector-card" aria-label="Conversation progress">
        <h4>Progress in this conversation</h4>
        {chat.todoActivity !== "active" && chat.todos.some((todo) => !isDone(todo.status)) &&
          <p className="pn-dim" role="status">{todoActivityLabel[chat.todoActivity ?? "inactive"]}. Unfinished items were kept.</p>}
        <InspectorChecklist todos={chat.todos} terminal={chat.todoActivity !== "active"} label="Conversation to-do progress" />
      </section>}
      {!pending && last && <section className="inspector-card pl-plan" aria-label="Latest plan">
        <h4>Latest proposal</h4>
        <p className="pl-state">{last.decision ? DECISION_LABEL[last.decision] : planEntryLabel(last)}</p>
        <div className="pl-body" tabIndex={0} aria-label="Last plan"><Markdown text={last.req.plan} /></div>
      </section>}
      {!pending && !last && !chat.todos.length && <InspectorEmpty title="No plan for this conversation"
        action={wb.page !== "chat" ? <button type="button" className="btn small" onClick={() => wb.navigate("chat")}>Open chat</button> : undefined}>
        Ask Maya to plan a request in chat. Proposals and reported progress appear here once they exist.
      </InspectorEmpty>}
      <InspectorPlanTrace entries={entries} onOpenTurn={jump} hasTurn={(id) => chat.items.some((item) => "turnId" in item && item.turnId === id)} />
    </div>
  </div>;
}
