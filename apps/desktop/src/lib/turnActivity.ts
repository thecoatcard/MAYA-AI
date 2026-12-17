import type { Turn } from "../hooks/useTurns.js";
import { toolStepLabel } from "./toolLabels.js";

export type TurnPhase = "preparing" | "thinking" | "working" | "writing" | "needs-input" | "ended" | "failed" | "cancelled" | "interrupted" | "completed" | "connection-required";
export const terminalTurnPhase = (phase: TurnPhase) => phase === "ended" || phase === "failed" || phase === "cancelled" || phase === "interrupted" || phase === "completed" || phase === "connection-required";

export const TURN_PHASE_LABEL: Record<TurnPhase, string> = {
  preparing: "Preparing",
  thinking: "Thinking",
  working: "Working",
  writing: "Writing reply",
  "needs-input": "Needs input",
  ended: "Run ended",
  failed: "Run failed",
  cancelled: "Run stopped",
  interrupted: "Run interrupted",
  completed: "Reply finished",
  "connection-required": "Connection required",
};

/** Own waiting gates override work; an active tool overrides an earlier still-open text stream. */
export function readTurnPhase(turn: Turn, { waiting = false, streaming = false } = {}): { phase: TurnPhase; activity?: string } {
  if (turn.done) return { phase: turn.outcome ?? "ended" };
  if (waiting) return { phase: "needs-input" };
  const tool = turn.steps.findLast((step) => step.kind === "tool" && step.status === "running");
  if (tool) return { phase: "working", activity: toolStepLabel(tool.tool) };
  if (streaming) return { phase: "writing" };
  if (turn.steps.some((step) => step.kind === "thinking" && step.status === "running")) return { phase: "thinking" };
  return { phase: turn.steps.length ? "working" : "preparing" };
}

export function endedDuration(turn: Turn): number | undefined {
  if (!turn.done || turn.endedAt === undefined || !Number.isFinite(turn.endedAt) || !Number.isFinite(turn.startedAt)) return;
  const elapsed = turn.endedAt - turn.startedAt;
  return elapsed >= 0 ? elapsed : undefined;
}
