import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Transport } from "../transport.js";

/**
 * "Ask the user" questions. Pure helpers + reducer (unit tested) and a thin hook that wires them to the transport.
 * Contract (all additive): events `question.request` / `question.cancel`; reply via request `question.reply`.
 */
export interface QOption { label: string; description?: string; value?: string }
export interface QuestionReq {
  id: string; turnId?: string; taskId?: string; header?: string; question: string;
  options: QOption[]; multiSelect: boolean; allowFreeText: boolean; placeholder?: string; defaultValue?: string;
}
export interface QAnswer { selected?: string[]; text?: string; cancelled?: boolean }
export type QStatus = "pending" | "answered" | "skipped" | "cancelled";
export interface QEntry { req: QuestionReq; status: QStatus; answer?: QAnswer; summary?: string; sending?: boolean; error?: string; lastAnswer?: QAnswer }
export interface QState { entries: QEntry[] }
export const EMPTY_QUESTIONS: QState = { entries: [] };

export type QAction =
  | { type: "request"; req: QuestionReq }
  | { type: "cancel"; id: string }
  | { type: "sending"; id: string; answer: QAnswer }
  | { type: "failed"; id: string; message: string }
  | { type: "answered"; id: string; answer: QAnswer }
  | { type: "finish"; turnId?: string; includeUnscoped?: boolean }
  | { type: "reset" };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** Validate/normalise a raw `question.request` payload. Returns null when it cannot be shown. */
export function normalizeRequest(d: any): QuestionReq | null {
  const id = str(d?.id), question = str(d?.question);
  if (!id || !question) return null;
  const options: QOption[] = (Array.isArray(d.options) ? d.options : [])
    .filter((o: any) => o && typeof o === "object" && str(o.label))
    .map((o: any) => ({ label: String(o.label), description: str(o.description), value: str(o.value) }));
  // A question with neither options nor free text could never be answered: fall back to free text.
  const allowFreeText = d.allowFreeText === true || options.length === 0;
  return {
    id, question, options, allowFreeText, multiSelect: d.multiSelect === true && options.length > 0,
    turnId: str(d.turnId), taskId: str(d.taskId), header: str(d.header), placeholder: str(d.placeholder),
    defaultValue: typeof d.defaultValue === "string" ? d.defaultValue : undefined,
  };
}

export const optionKey = (o: QOption) => o.value ?? o.label;
/** Single-select, options only: a click answers immediately (no Submit). */
export const isImmediate = (r: QuestionReq) => !r.allowFreeText && !r.multiSelect && r.options.length > 0;

export interface Draft { picked: string[]; other: boolean; text: string }

export function initialDraft(r: QuestionReq): Draft {
  const dv = r.defaultValue;
  if (dv === undefined || dv === "") return { picked: [], other: false, text: "" };
  if (r.options.some((o) => optionKey(o) === dv)) return { picked: [dv], other: false, text: "" };
  return r.allowFreeText ? { picked: [], other: true, text: dv } : { picked: [], other: false, text: "" };
}

/** Build the `question.reply` answer from the user's draft (single, multi, free-text, "Other"). */
export function buildAnswer(r: QuestionReq, d: Draft): QAnswer {
  const hasOpts = r.options.length > 0;
  const valid = new Set(r.options.map(optionKey));
  let picked = d.picked.filter((k) => valid.has(k));
  const other = r.allowFreeText && (!hasOpts || d.other);
  if (!r.multiSelect) picked = other && hasOpts ? [] : picked.slice(0, 1);
  const text = other ? d.text.trim() : "";
  const out: QAnswer = {};
  if (picked.length) out.selected = picked;
  if (text) out.text = text;
  return out;
}

export function canSubmit(r: QuestionReq, d: Draft): boolean {
  const a = buildAnswer(r, d);
  return !!a.selected?.length || !!a.text;
}

/** Human summary of an answer: option labels, then the typed text in curly quotes. */
export function summarizeAnswer(r: QuestionReq, a: QAnswer): string {
  if (a.cancelled) return "Skipped";
  const label = new Map(r.options.map((o) => [optionKey(o), o.label]));
  const parts = (a.selected ?? []).map((k) => label.get(k) ?? k);
  if (a.text) parts.push(`“${a.text}”`);
  return parts.join(", ") || "(no answer)";
}

export const answeredLine = (e: QEntry): string =>
  e.status === "skipped" ? "You skipped this question" : e.status === "cancelled" ? "Question cancelled" : `You answered: ${e.summary ?? ""}`;

const patch = (s: QState, id: string, f: (e: QEntry) => QEntry): QState => {
  let hit = false;
  const entries = s.entries.map((e) => (e.req.id === id ? ((hit = true), f(e)) : e));
  return hit ? { entries } : s;
};

export function reduceQuestions(s: QState, a: QAction): QState {
  switch (a.type) {
    case "request": return s.entries.some((e) => e.req.id === a.req.id) ? s : { entries: [...s.entries, { req: a.req, status: "pending" }] };
    case "cancel": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, status: "cancelled", sending: false, error: undefined } : e));
    case "sending": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, sending: true, error: undefined, lastAnswer: a.answer } : e));
    case "failed": return patch(s, a.id, (e) => (e.status === "pending" ? { ...e, sending: false, error: a.message } : e));
    case "answered": return patch(s, a.id, (e) => (e.status !== "pending" ? e : {
      ...e, status: a.answer.cancelled ? "skipped" : "answered", answer: a.answer, summary: summarizeAnswer(e.req, a.answer), sending: false, error: undefined }));
    case "finish": {
      const entries = s.entries.map((entry) => entry.status === "pending" && (!a.turnId || entry.req.turnId === a.turnId || (a.includeUnscoped && !entry.req.turnId))
        ? { ...entry, status: "cancelled" as const, sending: false, error: undefined } : entry);
      return entries.some((entry, i) => entry !== s.entries[i]) ? { entries } : s;
    }
    case "reset": return s.entries.length ? EMPTY_QUESTIONS : s;
  }
}

/** Pending questions queue in arrival order; only the first is interactive. */
export const pendingOf = (s: QState) => s.entries.filter((e) => e.status === "pending");
export const firstPending = (s: QState) => pendingOf(s)[0];
/** Entries to render: everything resolved, plus only the first pending one. */
export function visibleEntries(s: QState): QEntry[] {
  const first = firstPending(s);
  return s.entries.filter((e) => e.status !== "pending" || e === first);
}

export function useQuestions(tp: Transport) {
  const [state, dispatch] = useReducer(reduceQuestions, EMPTY_QUESTIONS);
  const inflight = useRef(new Map<string, { token: symbol; turnId?: string }>());
  const current = useRef(state);
  current.current = state;

  useEffect(() => tp.onEvent((ev, d) => {
    if (ev === "question.request") { const req = normalizeRequest(d); if (req && !req.taskId) dispatch({ type: "request", req }); }
    else if (ev === "question.cancel" && typeof d?.id === "string") {
      inflight.current.delete(d.id);
      dispatch({ type: "cancel", id: d.id });
    }
  }), [tp]);

  const answer = useCallback((id: string, a: QAnswer) => {
    const entry = current.current.entries.find((entry) => entry.req.id === id && entry.status === "pending");
    if (!entry || inflight.current.has(id)) return Promise.resolve(false);
    const token = Symbol(id);
    inflight.current.set(id, { token, turnId: entry.req.turnId });
    dispatch({ type: "sending", id, answer: a });
    return tp.request("question.reply", { id, answer: a })
      .then((reply) => {
        if (inflight.current.get(id)?.token !== token) return false;
        if (reply?.ok !== true) throw new Error("The answer was not confirmed.");
        dispatch({ type: "answered", id, answer: a });
        return true;
      })
      .catch((e) => {
        if (inflight.current.get(id)?.token === token) dispatch({ type: "failed", id, message: String(e?.message ?? e ?? "request failed") });
        return false;
      })
      .finally(() => { if (inflight.current.get(id)?.token === token) inflight.current.delete(id); });
  }, [tp]);

  const reset = useCallback(() => { inflight.current.clear(); dispatch({ type: "reset" }); }, []);
  const finish = useCallback((turnId?: string, includeUnscoped = true) => {
    for (const [id, request] of inflight.current) if (!turnId || request.turnId === turnId || (includeUnscoped && !request.turnId)) inflight.current.delete(id);
    dispatch({ type: "finish", turnId, includeUnscoped });
  }, []);
  return { state, answer, reset, finish };
}
