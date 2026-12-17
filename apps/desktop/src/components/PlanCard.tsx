import { useEffect, useId, useRef, useState } from "react";
import { Markdown } from "../lib/markdown.js";
import { MAX_FEEDBACK, canRevise, type PlanDecision, type PlanEntry } from "../hooks/usePlans.js";
import { useCollapse, useEnter } from "../hooks/useMotion.js";
import { ListIcon, SpinnerIcon } from "./Icons.js";
import { Button } from "../ui/index.js";

interface Props { entry: PlanEntry; onReply: (id: string, d: PlanDecision, feedback?: string) => void; /** show the plan in the right panel (Plan tab) */ onOpenPanel?: () => void }

/** Plan approval: the assistant finished exploring in Plan mode and proposes what it will do. */
export function PlanCard({ entry, onReply, onOpenPanel }: Props) {
  const { req, sending, error } = entry;
  const ref = useRef<HTMLElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const reviseBtn = useRef<HTMLButtonElement>(null);
  const [revising, setRevising] = useState(false);
  const [text, setText] = useState("");
  const titleId = useId(), fbId = useId();
  const box = useCollapse<HTMLDivElement>(revising);
  useEnter(ref, "fadeUp");
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => { setAnnouncement("A plan is ready for your approval."); }, [req.id]);
  useEffect(() => { if (revising) area.current?.focus(); }, [revising, box.mounted]);

  const closeRevise = () => { setRevising(false); reviseBtn.current?.focus(); };
  const send = () => { if (canRevise(text) && !sending) onReply(req.id, "revise", text); };

  return (
    <section ref={ref} tabIndex={-1} className="int plan-card" role="group" aria-labelledby={titleId} aria-busy={sending || undefined}>
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
      <header className="int-head">
        <ListIcon size={16} />
        <span id={titleId} className="int-title">Plan for your approval</span>
        <span className="int-sub">Nothing has been changed yet</span>
        {onOpenPanel && <button type="button" className="linkish plan-open" onClick={onOpenPanel} title="Show the plan and your to-do list in the right panel">Open in panel</button>}
      </header>
      <div className="plan-body" tabIndex={0} aria-label="Proposed plan"><Markdown text={req.plan} /></div>
      {box.mounted && (
        <div ref={box.ref} className="plan-revise">
          <label htmlFor={fbId} className="plan-fb-label">What should change?</label>
          <textarea id={fbId} ref={area} className="q-text-in" rows={3} maxLength={MAX_FEEDBACK} value={text} disabled={sending}
            placeholder="For example: skip the refactor and only fix the failing test"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.stopPropagation(); closeRevise(); }
              else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
            }} />
          <div className="plan-actions">
            <Button variant="primary" size="sm" disabled={!canRevise(text) || sending} onClick={send}>Send feedback</Button>
            <Button size="sm" disabled={sending} onClick={closeRevise}>Cancel</Button>
            <span className="q-hint">Ctrl+Enter to send</span>
          </div>
        </div>
      )}
      {error && <p className="q-error" role="alert">Could not send: {error}</p>}
      <div className="plan-actions" role="group" aria-label="Plan decision">
        <Button variant="primary" size="sm" disabled={sending} onClick={() => onReply(req.id, "approve-auto-edit")} title="Approve and switch to Auto-edit so file edits run without asking">Approve (auto-edit)</Button>
        <Button size="sm" disabled={sending} onClick={() => onReply(req.id, "approve-manual")} title="Approve and keep asking before every edit and command">Approve (manual)</Button>
        <Button ref={reviseBtn} size="sm" disabled={sending} aria-expanded={revising} onClick={() => (revising ? closeRevise() : setRevising(true))}>Revise</Button>
        <Button size="sm" className="plan-reject" disabled={sending} onClick={() => onReply(req.id, "reject")}>Reject</Button>
        {sending && <span className="q-sending" role="status"><SpinnerIcon size={14} className="spin" /> Sending…</span>}
      </div>
    </section>
  );
}
