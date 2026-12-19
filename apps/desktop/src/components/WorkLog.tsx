import { useId, useState, type ReactNode } from "react";
import type { Turn } from "../hooks/useTurns.js";
import { fmtDuration, plural } from "../lib/format.js";
import { endedDuration, readTurnPhase, terminalTurnPhase, TURN_PHASE_LABEL, type TurnPhase } from "../lib/turnActivity.js";
import { AlertIcon, ChevronRight } from "./Icons.js";
import { StepRow } from "./StepRow.js";
import "../styles/turnActivity.css";

function PhaseContent({ phase, children }: { phase: TurnPhase; children?: ReactNode }) {
  return <>
    <span className="turn-activity-mark" aria-hidden="true">{phase === "needs-input" || phase === "failed" || phase === "interrupted" ? <AlertIcon size={14} /> : <i />}</span>
    <span className="turn-activity-label">{TURN_PHASE_LABEL[phase]}</span>
    {children}
  </>;
}

export function TurnActivityPill({ phase }: { phase: TurnPhase }) {
  return <div className="turn-activity" data-turn-phase={phase}><PhaseContent phase={phase} /></div>;
}

/** Historical rows without provenance and partial turns do not have comparable rates. */
export function turnTokenDetail(turn: Turn): string {
  const stats = turn.stats;
  if (!stats) return "";
  const interrupted = stats.interruptedUsage;
  const fields = [
    ["input", interrupted?.inputTokens], ["output", interrupted?.outputTokens],
    ["thinking", interrupted?.thoughtTokens], ["cached", interrupted?.cachedTokens],
  ] as const;
  const known = fields.filter(([, count]) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
  const observed = known.length
    ? "Observed before interruption (tokens): " + known.map(([label, count]) => `${label} ${count}`).join(", ") : "";
  if (turn.outcome !== "completed") return observed;
  const withObserved = (main: string) => [main, observed].filter(Boolean).join(" · ");
  if (stats.outputTokenSource === "reported" && Number.isFinite(stats.tokensPerSec) && stats.tokensPerSec > 0) {
    return withObserved(stats.tokensPerSec.toFixed(1) + " reported tok/s (model-call time)");
  }
  if ((stats.outputTokenSource === "estimated" || stats.outputTokenSource === "mixed") &&
    Number.isSafeInteger(stats.outputTokens) && stats.outputTokens > 0) {
    return withObserved((stats.outputTokenSource === "mixed" ? "Reported + estimated tokens: ~" : "Estimated tokens: ~") + stats.outputTokens);
  }
  return observed;
}

/** The active phase and the trace are one row. Only actual, recorded steps are expanded. */
export function WorkLog({ turn, waiting = false, streaming = false, announce = true }: {
  turn: Turn; waiting?: boolean; streaming?: boolean; announce?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const traceId = useId();
  if (turn.voice) {
    return turn.steps.length ? <ul className="steps voice" aria-label="Voice tool calls">{turn.steps.map((s) => <StepRow key={s.id} step={s} turnId={turn.id} compact />)}</ul> : null;
  }

  const { phase, activity } = readTurnPhase(turn, { waiting, streaming });
  const terminal = terminalTurnPhase(phase);
  const state = terminal || phase === "needs-input" ? phase : "working";
  const issues = turn.steps.filter((step) => step.status === "error" || step.status === "denied").length;
  const n = turn.stats?.steps ?? turn.steps.length;
  const elapsed = endedDuration(turn);
  const hasTrace = turn.steps.length > 0;
  const label = TURN_PHASE_LABEL[phase];
  const detail = terminal
    ? [elapsed === undefined ? "" : fmtDuration(elapsed), n > 0 ? plural(n, "step") : ""].filter(Boolean).join(" · ")
    : activity;
  const show = hasTrace && open;
  const stats = terminal && turn.stats && (hasTrace || turn.stats.turns > 0 || turn.stats.interruptedUsage) ? [
    turn.stats.turns > 0 || hasTrace ? plural(turn.stats.turns, "turn") : "",
    turnTokenDetail(turn),
    turn.stats.observedInputTokens !== undefined ? `Observed input tokens: ${turn.stats.observedInputTokens}` : "",
    turn.stats.observedThoughtTokens !== undefined ? `Observed thought tokens: ${turn.stats.observedThoughtTokens}` : "",
  ].filter(Boolean).join(" · ") : "";
  const content = <PhaseContent phase={phase}>
    {detail && <span className="turn-activity-detail">{detail}</span>}
    {issues > 0 && <span className="turn-activity-issues">{plural(issues, "issue")}</span>}
  </PhaseContent>;

  return <div className="worklog turn-worklog" data-run-state={state} data-turn-phase={phase}>
    {hasTrace ? <button type="button" className="wl-head turn-activity" aria-expanded={show} aria-controls={traceId} onClick={() => setOpen((value) => !value)}>
      {content}<ChevronRight size={14} className="wl-chev" />
    </button> : <div className="turn-activity">{content}</div>}
    {hasTrace && <div className="wl-body" id={traceId} hidden={!show}>
      {show && <ul className="steps" aria-label="Recorded steps">{turn.steps.map((step) => <StepRow key={step.id} step={step} turnId={turn.id} staticProgress />)}</ul>}
      {show && stats && <p className="wl-stats muted">{stats}</p>}
    </div>}
    {!hasTrace && stats && <p className="wl-stats muted" aria-label="Model activity">{stats}</p>}
    {announce && <span className="sr-only" role="status" aria-live="polite">{label}</span>}
  </div>;
}
