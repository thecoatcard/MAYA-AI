import { useEffect, useRef, useState } from "react";
import type { Turn } from "../hooks/useTurns.js";
import { fmtDuration, plural } from "../lib/format.js";
import { toolStepLabel } from "../lib/toolLabels.js";
import { ChevronRight, SpinnerIcon } from "./Icons.js";
import { StepRow } from "./StepRow.js";
import { useCollapse } from "../hooks/useMotion.js";

function useTick(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [active]);
  return now;
}

/** Whole seconds as "12s" or "1m 5s". */
const fmtSecs = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

/** Chat events report lifecycle, not a reliable success/failure outcome. */
export function WorkLog({ turn, waiting = false }: { turn: Turn; waiting?: boolean }) {
  const running = !turn.done;
  const now = useTick(running);
  const [open, setOpen] = useState(running);
  const touched = useRef(false);
  const live = useRef(false); // steps that arrive after the log mounted animate in; the initial list does not
  useEffect(() => { live.current = true; }, []);
  const body = useCollapse<HTMLDivElement>(open);
  useEffect(() => { if (turn.done && !touched.current) setOpen(false); }, [turn.done]);

  if (turn.voice) {
    return turn.steps.length ? <ul className="steps voice" aria-label="Voice tool calls">{turn.steps.map((s) => <StepRow key={s.id} step={s} compact />)}</ul> : null;
  }

  const n = turn.stats?.steps ?? turn.steps.length;
  const total = (turn.endedAt ?? now) - turn.startedAt;
  const active = turn.steps.find((s) => s.status === "running");
  const activity = active?.kind === "tool" ? toolStepLabel(active.tool) : "";
  const secs = Math.max(0, Math.floor(total / 1000));
  const st = turn.stats;
  const stats = [fmtDuration(total), plural(n, "step"), st && plural(st.turns, "turn"), st && st.tokensPerSec > 0 && `${st.tokensPerSec.toFixed(1)} tok/s`].filter(Boolean).join(" · ");
  const toggle = () => { touched.current = true; setOpen((o) => !o); };
  const state = !running ? "ended" : waiting ? "needs-input" : "working";
  const label = state === "ended" ? "Run ended" : state === "needs-input" ? "Needs input" : "Working";
  const detail = state === "ended" ? `${fmtDuration(total)} · ${plural(n, "step")}`
    : [state === "working" ? activity : "", fmtSecs(secs)].filter(Boolean).join(" · ");


  return (
    <div className={`worklog ${running ? "running" : "done"}${state === "needs-input" ? " waiting" : ""}`} data-run-state={state}>
      <button type="button" className="wl-head" aria-expanded={open} onClick={toggle}>
        <ChevronRight size={14} className="wl-chev" />
        <span className={running ? "wl-title strong" : "wl-title"}>{label} · {detail}</span>
        {running && !waiting && <SpinnerIcon size={14} className="spin" aria-hidden="true" />}
      </button>
      {body.mounted && (
        <div className="wl-body" ref={body.ref}>
          {turn.steps.length > 0 && <ul className="steps">{turn.steps.map((s) => <StepRow key={s.id} step={s} fresh={live.current} />)}</ul>}
          {!running && <p className="wl-stats muted">{stats}</p>}
        </div>
      )}
      <span className="sr-only" role="status" aria-live="polite">{label}</span>
    </div>
  );
}
