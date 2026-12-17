import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Perm } from "../lib/types.js";
import { canAlwaysAllow, showArgs } from "../lib/format.js";
import { canAllowPrefix, prefixLabel } from "../lib/permissions.js";
import { isEmailPreview, type EmailPreviewData } from "../lib/emailPreview.js";
import { baselinePatch, createStaleGuard, mergePatch, revisionLine, sendLabel, type DesignPatch, type Feedback } from "../lib/emailRevise.js";
import { AlertIcon, SpinnerIcon } from "./Icons.js";
import { Button, Tag } from "../ui/index.js";
import { EmailPreview } from "./EmailPreview.js";
import { EmailRevisePanel } from "./EmailRevisePanel.js";
import { PermArgs, PermNote } from "./PermExtras.js";
import "../styles/approvalCards.css";
import { useCollapse, useEnter } from "../hooks/useMotion.js";

interface Props {
  perm: Perm;
  onReply: (p: Perm, decision: string) => void;
  onPreview?: (id: string, patch: DesignPatch) => Promise<unknown>;
  onRevise?: (p: Perm, f: Feedback) => Promise<void>;
}

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable);

function RevisionNote({ perm }: { perm: Perm }) {
  const ref = useRef<HTMLDivElement>(null);
  useEnter(ref, "popIn");
  return (
      <div ref={ref} className="q-done answered rv-done" role="status" aria-label="Revision requested">
        <p className="q-done-a"><SpinnerIcon size={14} className="spin" /><span>{revisionLine(perm.revised!)}</span></p>
      </div>
  );
}

/** Risk to chip tone (Stage 1 recipe): reads are neutral, edits informational, commands warn, deletes and outside actions are bad. */
export const RISK_TONE: Record<string, "neutral" | "info" | "warn" | "bad"> = { read: "neutral", write: "info", exec: "warn", destructive: "bad", external: "bad" };

const RISK_NOTE: Record<string, string> = {
  read: "Reads only",
  write: "Changes files or data",
  exec: "Runs a command",
  destructive: "Can delete or overwrite data",
  external: "Can affect external services or data",
};

const ACTION_LABEL: Readonly<Record<string, string>> = {
  edit_file: "Edit a file", write_file: "Write a file", bash: "Run a command",
  gmail_send: "Send an email", create_agent: "Create an agent",
};

function SimplePerm({ perm, onReply }: Pick<Props, "perm" | "onReply">) {
  const ref = useRef<HTMLElement>(null);
  useEnter(ref, "fadeUp");
  const prefix = canAllowPrefix(perm.tool, perm.risk, perm.prefix) ? perm.prefix : null;
  const note = RISK_NOTE[perm.risk];
  const tone = RISK_TONE[perm.risk] ?? "neutral";
  return (
    <section ref={ref} className={`int perm ${perm.risk}`} data-tone={tone === "neutral" ? undefined : tone} role="alertdialog" aria-label={`${perm.tool} needs approval, risk ${perm.risk}`}>
      <div className="int-head">
        <AlertIcon size={16} /><span className="int-title">{Object.hasOwn(ACTION_LABEL, perm.tool) ? ACTION_LABEL[perm.tool] : "Review a tool action"}</span>
        <Tag className="risk" tone={tone} title={note} aria-label={`Risk: ${perm.risk}${note ? `. ${note}` : ""}`}>{perm.risk}</Tag>
      </div>
      <div className="perm-review-details">
        <p className="perm-scope"><code>{perm.tool}</code> · {note ?? "Tool action"}.</p>
        <PermNote note={perm.note} />
        <PermArgs args={perm.args} />
      </div>
      <div className="int-actions">
        <Button variant="primary" size="sm" onClick={() => onReply(perm, "allow")}>Approve once</Button>
        {prefix && <Button size="sm" className="perm-prefix" onClick={() => onReply(perm, "allow-prefix")} title="Remember this command prefix for this folder. Chained commands still ask.">Always allow <code>{prefixLabel(prefix)}</code></Button>}
        {canAlwaysAllow(perm.tool, perm.risk) && <Button size="sm" onClick={() => onReply(perm, "allow-always")}>Always allow</Button>}
        <Button size="sm" onClick={() => onReply(perm, "deny")}>Deny</Button>
      </div>
    </section>
  );
}

export function PermissionCard({ perm, onReply, onPreview, onRevise }: Props) {
  if (perm.fileDiff) {
    const { path, offset, removed, added } = perm.fileDiff;
    return <section className="int perm write" data-tone="info" role="alertdialog" aria-label="Approve exact workspace file edit">
      <div className="int-head"><AlertIcon size={16} /><span className="int-title">Edit <b>{path}</b></span></div>
      <p>One replacement at offset {offset}. Quoted text preserves whitespace. Approving applies this edit once.</p>
      <strong>Remove</strong><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(removed)}</pre>
      <strong>Add</strong><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(added)}</pre>
      <div className="int-actions">
        <Button variant="primary" size="sm" onClick={() => onReply(perm, "allow")}>Approve this edit</Button>
        <Button size="sm" onClick={() => onReply(perm, "deny")}>Deny</Button>
      </div>
    </section>;
  }
  if (perm.revised !== undefined) return <RevisionNote perm={perm} />;
  if (isEmailPreview(perm.preview)) return <EmailCard perm={perm} email={perm.preview} onReply={onReply} onPreview={onPreview} onRevise={onRevise} />;
  return <SimplePerm perm={perm} onReply={onReply} />;
}

function EmailCard({ perm, email, onReply, onPreview, onRevise }: Props & { email: EmailPreviewData }) {
  const ref = useRef<HTMLElement>(null);
  const reviseBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => { ref.current?.focus(); }, [email]);
  useEnter(ref, "fadeUp");
  const send = perm.tool === "gmail_send";
  const editable = useMemo(() => (Array.isArray(perm.editable) ? perm.editable.filter((k) => typeof k === "string") : []), [perm.editable]);
  const baseline = useMemo(() => baselinePatch(perm.args), [perm.args]);

  const [open, setOpen] = useState(false);
  const rv = useCollapse<HTMLDivElement>(open && !!onRevise);
  const [shown, setShown] = useState<EmailPreviewData>(email);
  const [patch, setPatch] = useState<DesignPatch>({});
  const [loading, setLoading] = useState(false);
  const [designError, setDesignError] = useState<string | null>(null);
  const guard = useRef(createStaleGuard());
  const applied = useRef<DesignPatch>({}); // what the backend currently remembers
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); guard.current.invalidate(); }, []);

  const fire = (p: DesignPatch) => {
    if (!onPreview) return;
    const n = guard.current.next();
    setLoading(true); setDesignError(null);
    onPreview(perm.id, p).then((r) => {
      if (!guard.current.isCurrent(n)) return;
      if (isEmailPreview(r)) setShown(r);
      applied.current = p; setLoading(false);
    }).catch((e) => {
      if (!guard.current.isCurrent(n)) return;
      setLoading(false); setDesignError(String(e?.message ?? e)); setPatch(applied.current);
    });
  };
  const onDesign = (change: Parameters<typeof mergePatch>[1], debounce = false) => {
    const next = mergePatch(patch, change);
    setPatch(next);
    if (timer.current) clearTimeout(timer.current);
    if (debounce) timer.current = setTimeout(() => fire(next), 220); else fire(next);
  };
  const resetDesign = () => {
    if (timer.current) clearTimeout(timer.current);
    setPatch({}); fire(baseline);
  };

  const openPanel = () => {
    setOpen(true);
    ref.current?.querySelector<HTMLTextAreaElement>(".rv-text")?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (typing(e.target) && (e.target as HTMLElement).closest(".revise")) { setOpen(false); reviseBtn.current?.focus(); }
      else onReply(perm, "deny");
    } else if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target) && onRevise) {
      e.preventDefault(); openPanel();
    }
  };
  const label = send ? "Send email" : "Save draft";
  const primary = sendLabel(label, patch);

  return (
    <section ref={ref} tabIndex={-1} className="int int-email" role="alertdialog" aria-label={send ? "Review email before sending" : "Review email draft"} onKeyDown={onKeyDown}>
      <div className="int-head"><AlertIcon size={16} /><span className="int-title">{send ? "Review email before sending" : "Save this email as a draft"}</span><Tag className="risk" tone={RISK_TONE[perm.risk] ?? "neutral"}>{perm.risk}</Tag></div>
      <div className="int-scroll">
        <EmailPreview email={shown} loading={loading} />
        {rv.mounted && onRevise && (
          <div ref={rv.ref} className="rv-collapse"><EmailRevisePanel editable={editable} patch={patch} baseline={baseline} designError={designError} onDesign={onDesign} onResetDesign={resetDesign}
            onRevise={(f) => onRevise(perm, f)} /></div>)}
      </div>
      <div className="int-bar">
        {send && <div className="int-warn">This email will be sent from your Gmail account.</div>}
        <div className="int-actions">
          <Button variant="primary" size="sm" onClick={() => onReply(perm, "allow")}>{primary}</Button>
          {!send && canAlwaysAllow(perm.tool, perm.risk) && <Button size="sm" onClick={() => onReply(perm, "allow-always")}>Always allow</Button>}
          {onRevise && <Button ref={reviseBtn} size="sm" aria-expanded={open} onClick={() => (open ? setOpen(false) : openPanel())}>{open ? "Hide revise" : "Revise…"}</Button>}
          <Button size="sm" onClick={() => onReply(perm, "deny")}>Deny</Button>
          <span className="int-hint">{onRevise ? "R to revise · Esc to deny" : "Esc to deny"}</span>
        </div>
      </div>
    </section>
  );
}
