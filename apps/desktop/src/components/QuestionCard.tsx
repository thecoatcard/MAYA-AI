import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  answeredLine, buildAnswer, canSubmit, initialDraft, isImmediate, optionKey,
  type Draft, type QAnswer, type QEntry,
} from "../hooks/useQuestions.js";
import { CheckIcon, QuestionIcon, SpinnerIcon } from "./Icons.js";
import { useEnter } from "../hooks/useMotion.js";
import { Button, Tag } from "../ui/index.js";

interface Props {
  entry: QEntry;
  /** Other questions still waiting behind this one. */
  more?: number;
  onAnswer: (id: string, answer: QAnswer) => void;
}

export function questionAttentionElsewhere(card: HTMLElement | null) {
  const a = document.activeElement;
  if (a && a !== document.body && !card?.contains(a)) return true;
  const thread = card?.closest(".thread");
  return !!thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight > 48;
}

/** Read-only summary once a question is resolved. Stays in the thread as history. */
function QuestionSummary({ entry }: { entry: QEntry }) {
  const { req, status } = entry;
  const cancelled = status === "cancelled";
  const ref = useRef<HTMLDivElement>(null);
  useEnter(ref, "popIn", status === "answered");
  return (
    <div ref={ref} className={`q-done ${status}`} role="note" aria-label={cancelled ? "Question cancelled" : `Question: ${req.question}`}>
      {!cancelled && <p className="q-done-q">{req.question}</p>}
      <p className="q-done-a">
        {status === "answered" ? <CheckIcon size={14} /> : <QuestionIcon size={14} />}
        <span>{answeredLine(entry)}</span>
      </p>
    </div>
  );
}

/**
 * Question card: the assistant is unsure and asks. Options (radio/checkbox semantics), free text, or both.
 * Keys: 1-9 pick an option, Enter submits, Esc skips. Focus moves in on mount unless the user is typing elsewhere.
 */
export function QuestionCard({ entry, more = 0, onAnswer }: Props) {
  if (entry.status !== "pending") return <QuestionSummary entry={entry} />;
  return <PendingCard entry={entry} more={more} onAnswer={onAnswer} />;
}

function PendingCard({ entry, more, onAnswer }: Required<Pick<Props, "more">> & Omit<Props, "more">) {
  const { req, sending, error } = entry;
  const uid = useId();
  const titleId = `${uid}-q`;
  const root = useRef<HTMLElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<Draft>(() => initialDraft(req));
  const [attention, setAttention] = useState(false);
  const [announce, setAnnounce] = useState("");
  useEnter(root, "fadeUp"); // visual only; focus below happens immediately
  const hasOpts = req.options.length > 0;
  const immediate = isImmediate(req);
  const showText = req.allowFreeText && (!hasOpts || draft.other);
  const textLabel = req.placeholder ?? (hasOpts ? "Or type your own answer…" : "Type your answer…");

  const focusIn = (explicit = false) => {
    const el = root.current; if (!el) return;
    const target = el.querySelector<HTMLElement>("textarea, .q-opt[tabindex='0'], .q-opt") ?? el;
    target.focus({ preventScroll: !explicit });
    if (explicit) el.scrollIntoView?.({ block: "nearest" });
  };

  useEffect(() => {
    if (questionAttentionElsewhere(root.current)) setAttention(true); else focusIn();
    setAnnounce(`The assistant needs your input: ${req.question}`); // set after mount so the polite live region fires once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = (a: QAnswer) => { if (!sending) onAnswer(req.id, a); };
  const skip = () => send({ cancelled: true });
  const submit = () => { if (canSubmit(req, draft)) send(buildAnswer(req, draft)); };

  const pick = (key: string) => {
    if (sending) return;
    if (immediate) { send({ selected: [key] }); return; }
    setDraft((d) => {
      if (req.multiSelect) return { ...d, picked: d.picked.includes(key) ? d.picked.filter((k) => k !== key) : [...d.picked, key] };
      return { ...d, picked: [key], other: false };
    });
  };
  const toggleOther = () => {
    if (sending) return;
    const on = req.multiSelect ? !draft.other : true;
    setDraft((d) => ({ ...d, other: on, picked: req.multiSelect ? d.picked : [] }));
    if (on) setTimeout(() => text.current?.focus(), 0);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    const t = e.target as HTMLElement;
    const inField = t.tagName === "TEXTAREA" || t.tagName === "INPUT";
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); skip(); return; }
    if (e.key === "Enter" && !e.shiftKey) {
      // Enter on an option button selects it (native); anywhere else (card, textarea) submits.
      if (t.classList.contains("q-opt") || t.tagName === "BUTTON") return;
      if (!immediate) { e.preventDefault(); submit(); }
      return;
    }
    if (!inField && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const n = Number(e.key) - 1;
      const o = req.options[n];
      if (o) { e.preventDefault(); pick(optionKey(o)); }
      else if (n === req.options.length && hasOpts && req.allowFreeText) { e.preventDefault(); toggleOther(); }
      return;
    }
    const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
    const backward = e.key === "ArrowUp" || e.key === "ArrowLeft";
    if (!sending && (forward || backward) && t.classList.contains("q-opt")) {
      const all = Array.from(root.current?.querySelectorAll<HTMLElement>(".q-opt:not(:disabled)") ?? []);
      const i = all.indexOf(t);
      if (i < 0) return;
      const next = (i + (forward ? 1 : all.length - 1)) % all.length;
      if (!req.multiSelect) {
        const option = req.options[next];
        setDraft((d) => ({ ...d, picked: option ? [optionKey(option)] : [], other: !option }));
      }
      // Moving through choices never submits an immediate one before explicit activation.
      e.preventDefault();
      all[next]?.focus();
    }
  };

  const role = req.multiSelect ? "checkbox" : "radio";
  const isOn = (k: string) => draft.picked.includes(k);
  const ready = canSubmit(req, draft);
  const tabKey = draft.other ? null : (draft.picked[0] ?? (req.options[0] ? optionKey(req.options[0]) : null));

  return (
    <section ref={root} tabIndex={-1} className={`int qcard${attention ? " attention" : ""}${sending ? " sending" : ""}`} role="group"
      aria-labelledby={titleId} aria-busy={sending || undefined} onKeyDown={onKeyDown} data-question-id={req.id}>
      <span className="sr-only" role="status" aria-live="polite">{announce}</span>
      <header className="int-head q-head">
        <span className="q-icon" aria-hidden="true"><QuestionIcon size={16} /></span>
        <span className="int-title">Needs your input</span>
        {req.header && <Tag>{req.header}</Tag>}
        {more > 0 && <span className="q-more" title="Questions waiting behind this one">+{more} more</span>}
        {attention && <Button variant="primary" size="sm" className="q-answer-btn" onClick={() => { setAttention(false); focusIn(true); }}>Answer</Button>}
      </header>
      <p id={titleId} className="q-text">{req.question}</p>

      {hasOpts && (
        <div className="q-opts" role={req.multiSelect ? "group" : "radiogroup"} aria-labelledby={titleId}>
          {req.options.map((o, i) => {
            const k = optionKey(o);
            return (
              <button key={k + i} type="button" role={role} aria-checked={isOn(k)} className={`q-opt${isOn(k) ? " on" : ""}`}
                tabIndex={req.multiSelect || k === tabKey ? 0 : -1} disabled={sending} onClick={() => pick(k)}>
                <span className={`q-mark ${req.multiSelect ? "box" : "dot"}`} aria-hidden="true">{isOn(k) && req.multiSelect ? <CheckIcon size={12} /> : null}</span>
                <span className="q-opt-body">
                  <span className="q-opt-label">{o.label}</span>
                  {o.description && <span className="q-opt-desc">{o.description}</span>}
                </span>
                {i < 9 && <kbd className="q-key" aria-hidden="true">{i + 1}</kbd>}
              </button>
            );
          })}
          {req.allowFreeText && (
            <button type="button" role={role} aria-checked={draft.other} className={`q-opt other${draft.other ? " on" : ""}`} tabIndex={req.multiSelect || draft.other ? 0 : -1} disabled={sending} onClick={toggleOther}>
              <span className={`q-mark ${req.multiSelect ? "box" : "dot"}`} aria-hidden="true">{draft.other && req.multiSelect ? <CheckIcon size={12} /> : null}</span>
              <span className="q-opt-body"><span className="q-opt-label">Other{"…"}</span></span>
              {req.options.length < 9 && <kbd className="q-key" aria-hidden="true">{req.options.length + 1}</kbd>}
            </button>
          )}
        </div>
      )}

      {showText && (
        <textarea ref={text} className="q-text-in" rows={hasOpts ? 2 : 3} value={draft.text} disabled={sending}
          placeholder={textLabel} aria-label={textLabel}
          onChange={(e) => setDraft((d) => ({ ...d, text: e.target.value }))} />
      )}

      {error && (
        <p className="q-error" role="alert">
          Could not send your answer: {error}
          <Button size="sm" onClick={() => send(entry.lastAnswer ?? { cancelled: true })}>Retry</Button>
        </p>
      )}

      <footer className="q-actions">
        {!immediate && (
          <Button variant="primary" size="sm" disabled={!ready} loading={sending} onClick={submit}>{sending ? "Sending…" : "Submit"}</Button>
        )}
        {immediate && sending && <span className="q-sending"><SpinnerIcon size={14} className="spin" /> Sending{"…"}</span>}
        <Button size="sm" disabled={sending} onClick={skip}>Skip</Button>
        <span className="q-hint" aria-hidden="true">
          {hasOpts ? "1–9 to choose · " : ""}{immediate ? "" : "Enter to submit · "}Esc to skip
        </span>
      </footer>
    </section>
  );
}
