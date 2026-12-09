// Custom-agent child steps -> `agent.step` events (work log). Pure so it is unit-testable.
import { stepDetail } from "./turn.js";

/** Structural copy of tools-agent's ChildStep (kept local so this module has no runtime dependency). */
export interface ChildStepLike { agent: string; tool: string; args: unknown; status: "run" | "denied" | "error" }

export interface AgentStepEvent {
  turnId?: string;
  taskId?: string;
  agent: string;
  tool: string;
  status: "run" | "denied" | "error";
  /** Redacted primary argument (path/query/command...), 200 chars max; never file contents. */
  detail?: string;
  at: number;
}

/** Build the event payload. `scope` says which parent turn/task the child belongs to (turnId may be undefined between turns). */
export function agentStepEvent(s: ChildStepLike, scope: { turnId?: string; taskId?: string }, now = Date.now()): AgentStepEvent {
  const detail = stepDetail(s.args);
  return {
    ...(scope.turnId ? { turnId: scope.turnId } : {}),
    ...(scope.taskId ? { taskId: scope.taskId } : {}),
    agent: String(s.agent).slice(0, 64),
    tool: String(s.tool).slice(0, 100),
    status: s.status === "denied" || s.status === "error" ? s.status : "run",
    ...(detail ? { detail } : {}),
    at: now,
  };
}
