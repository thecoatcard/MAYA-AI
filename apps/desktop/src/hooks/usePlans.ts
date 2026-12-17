import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Transport } from "../transport.js";

/** Plan approval ("exit_plan_mode"). Events `plan.request` / `plan.resolved` (legacy `plan.cancel`); reply with request `plan.reply`. */
export type PlanDecision = "approve-auto-edit" | "approve-manual" | "revise" | "reject";
export interface PlanReq { id: string; plan: string; turnId?: string; taskId?: string; requestedAt?: number }
export type PlanStatus = "pending" | "resolved" | "cancelled";
export interface PlanEntry { req: PlanReq; status: PlanStatus; decision?: PlanDecision; outcome?: "cancelled" | "expired"; resolvedAt?: number; feedback?: string; sending?: boolean; error?: string }
export interface PlanState { entries: PlanEntry[] }
export const EMPTY_PLANS: PlanState = { entries: [] };

export type PlanAction =
  | { type: "request"; req: PlanReq }
  | { type: "cancel"; id: string }
  | { type: "sending"; id: string }
  | { type: "failed"; id: string; message: string }
  | { type: "resolved"; id: string; decision: PlanDecision; feedback?: string }
  | { type: "trace"; id: string; decision: PlanDecision | "cancelled" | "expired"; resolvedAt: number }
  | { type: "finish"; turnId?: string; includeUnscoped?: boolean }
  | { type: "reset" };

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

const timestamp = (v: unknown) => {
  const time = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
};

export function normalizePlanTrace(d: any): Extract<PlanAction, { type: "trace" }> | null {
  const id = str(d?.id), decision = d?.decision, resolvedAt = timestamp(d?.resolvedAt);
  if (!id || resolvedAt === undefined || !["approve-auto-edit", "approve-manual", "revise", "reject", "cancelled", "expired"].includes(decision)) return null;
  return { type: "trace", id, decision, resolvedAt };
}

export function normalizePlan(d: any): PlanReq | null {
  const id = str(d?.id), plan = typeof d?.plan === "string" ? d.plan : "";
  if (!id || !plan.trim()) return null;
  const requestedAt = timestamp(d.requestedAt);
  return { id, plan, turnId: str(d.turnId), taskId: str(d.taskId), ...(requestedAt !== undefined ? { requestedAt } : {}) };
}

export const MAX_FEEDBACK = 2000;
export const canRevise = (feedback: string) => feedback.trim().length > 0 && feedback.length <= MAX_FEEDBACK;

export const DECISION_LABEL: Record<PlanDecision, string> = {
  "approve-auto-edit": "Plan approved. Edits will run automatically.",
  "approve-manual": "Plan approved. Each step will ask first.",
  revise: "You asked for changes to the plan.",
  reject: "Plan rejected.",
};

const patch = (s: PlanState, id: string, f: (e: PlanEntry) => PlanEntry): PlanState => {
  let hit = false;
  const entries = s.entries.map((e) => (e.req.id === id ? ((hit = true), f(e)) : e));
  return hit ? { entries } : s;
};

export function reducePlans(s: PlanState, a: PlanAction): PlanState {
  switch (a.type) {
    case "request": return s.entries.some((e) => e.req.id === a.req.id) ? s : { entries: [...s.entries, { req: a.req, status: "pending" }] };
    case "cancel": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, status: "cancelled", sending: false, error: undefined } : e));
    case "sending": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, sending: true, error: undefined } : e));
    case "failed": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, sending: false, error: a.message } : e));
    case "resolved": return patch(s, a.id, (e) => {
      if (e.status === "resolved" && e.decision === a.decision && a.feedback) return { ...e, feedback: a.feedback };
      return e.status === "pending" ? { ...e, status: "resolved", decision: a.decision, feedback: a.feedback, sending: false, error: undefined } : e;
    });
    case "trace": return patch(s, a.id, (e) => a.decision === "expired" || a.decision === "cancelled"
      ? { ...e, status: "cancelled", outcome: a.decision, decision: undefined, resolvedAt: a.resolvedAt, sending: false, error: undefined }
      : { ...e, status: "resolved", decision: a.decision, resolvedAt: a.resolvedAt, sending: false, error: undefined });
    case "finish": {
      const entries = s.entries.map((entry) => entry.status === "pending" && (!a.turnId || entry.req.turnId === a.turnId || (a.includeUnscoped && !entry.req.turnId))
        ? { ...entry, status: "cancelled" as const, sending: false, error: undefined } : entry);
      return entries.some((entry, i) => entry !== s.entries[i]) ? { entries } : s;
    }
    case "reset": return s.entries.length ? EMPTY_PLANS : s;
  }
}

export const firstPendingPlan = (s: PlanState) => s.entries.find((e) => e.status === "pending");

export function usePlans(tp: Transport, onResolved?: (e: PlanEntry) => void) {
  const [state, dispatch] = useReducer(reducePlans, EMPTY_PLANS);
  const inflight = useRef(new Map<string, { token: symbol; turnId?: string }>());
  const stateRef = useRef(state);
  stateRef.current = state;
  const cb = useRef(onResolved);
  cb.current = onResolved;

  useEffect(() => tp.onEvent((ev, d) => {
    if (ev === "plan.request") { const req = normalizePlan(d); if (req && !req.taskId) dispatch({ type: "request", req }); }
    else if (ev === "plan.resolved" && !d?.taskId) {
      const trace = normalizePlanTrace(d);
      if (trace) {
        if (trace.decision === "cancelled" || trace.decision === "expired") inflight.current.delete(trace.id);
        dispatch(trace);
      }
    } else if (ev === "plan.cancel" && typeof d?.id === "string") {
      inflight.current.delete(d.id);
      dispatch({ type: "cancel", id: d.id });
    }
  }), [tp]);

  const reply = useCallback((id: string, decision: PlanDecision, feedback?: string) => {
    const entry = stateRef.current.entries.find((item) => item.req.id === id && item.status === "pending");
    if (!entry || inflight.current.has(id)) return;
    if (decision === "revise" && !canRevise(feedback ?? "")) return;
    const token = Symbol(id);
    inflight.current.set(id, { token, turnId: entry.req.turnId });
    dispatch({ type: "sending", id });
    const params = decision === "revise" ? { id, decision, feedback: feedback!.trim() } : { id, decision };
    tp.request("plan.reply", params)
      .then((reply) => {
        if (inflight.current.get(id)?.token !== token) return;
        if (reply?.ok !== true) throw new Error("The decision was not confirmed.");
        dispatch({ type: "resolved", id, decision, feedback: params.feedback as string | undefined });
        const e = stateRef.current.entries.find((x) => x.req.id === id);
        if (e) cb.current?.({ ...e, status: "resolved", decision, feedback: params.feedback as string | undefined });
      })
      .catch((e) => { if (inflight.current.get(id)?.token === token) dispatch({ type: "failed", id, message: String(e?.message ?? e ?? "request failed") }); })
      .finally(() => { if (inflight.current.get(id)?.token === token) inflight.current.delete(id); });
  }, [tp]);

  /** Cancelling is the backend's job (plan.cancel event); this only tells it the user walked away. */
  const reset = useCallback(() => { inflight.current.clear(); dispatch({ type: "reset" }); }, []);
  const finish = useCallback((turnId?: string, includeUnscoped = true) => {
    for (const [id, request] of inflight.current) if (!turnId || request.turnId === turnId || (includeUnscoped && !request.turnId)) inflight.current.delete(id);
    dispatch({ type: "finish", turnId, includeUnscoped });
  }, []);
  return { state, reply, reset, finish, pending: firstPendingPlan(state) };
}
