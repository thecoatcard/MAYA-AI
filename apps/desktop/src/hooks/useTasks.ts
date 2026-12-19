import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { isUnsupported, RpcError, type Transport } from "../transport.js";
import type { Perm } from "../lib/types.js";
import { EMPTY_TASKS, reduceTasks, friendlyTaskError, type Task } from "../lib/tasks.js";
import { EMPTY_QUESTIONS, normalizeRequest, reduceQuestions, type QAnswer, type QEntry } from "./useQuestions.js";
import type { TaskModeParams } from "../lib/taskMode.js";
import { setModeParams } from "../lib/taskMode.js";
import type { Mode } from "../lib/modes.js";
import { EMPTY_PLANS, normalizePlan, normalizePlanTrace, reducePlans, canRevise, type PlanDecision, type PlanEntry } from "./usePlans.js";

/**
 * Task store, mounted once at the App level so events that arrive while another page is open are not lost.
 * Summaries come from tasks.list / task.update; the log (steps + streamed output) is loaded on demand with tasks.get
 * and then kept live by task.step / task.output.
 */
export function useTasks(tp: Transport) {
  const [state, dispatch] = useReducer(reduceTasks, EMPTY_TASKS);
  const alive = useRef(true);
  const loading = useRef(new Map<string, symbol>());
  const workspaceRevision = useRef(0);
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const reload = useCallback(() => tp.request("tasks.list", {}).then(
    (r) => { if (alive.current) dispatch({ type: "list", tasks: r }); },
    (e) => { if (alive.current) dispatch(isUnsupported(e) ? { type: "unavailable" } : { type: "list", tasks: null }); },
  ), [tp]);

  useEffect(() => {
    void reload();
    return tp.onEvent((ev, d) => {
      if (ev === "task.update") dispatch({ type: "update", task: d?.task });
      else if (ev === "task.step") dispatch({ type: "step", taskId: String(d?.taskId ?? ""), step: d?.step });
      else if (ev === "agent.step" && d?.taskId) dispatch({ type: "agentStep", taskId: String(d.taskId), step: d });
      else if (ev === "task.output") dispatch({ type: "output", taskId: String(d?.taskId ?? ""), text: String(d?.text ?? ""),
        ...(d?.replace === true ? { replace: true } : {}), revision: d?.revision });
      else if (ev === "workspace") {
        workspaceRevision.current++;
        loading.current.clear();
        setDetailErrors({});
        void reload();
      }
    });
  }, [tp, reload]);

  /** Load the full log of one task (steps + output). Safe to call repeatedly. */
  const loadDetail = useCallback(async (id: string) => {
    if (loading.current.has(id)) return;
    const token = Symbol(id);
    loading.current.set(id, token);
    const current = () => alive.current && loading.current.get(id) === token;
    setDetailErrors((p) => {
      if (!(id in p)) return p;
      const { [id]: _error, ...rest } = p;
      return rest;
    });
    try {
      const t = await tp.request("tasks.get", { id });
      if (t?.id !== id) throw new Error("Task log is unavailable.");
      if (current()) dispatch({ type: "detail", id, task: t });
    } catch (e) {
      if (current()) setDetailErrors((p) => ({ ...p, [id]: friendlyTaskError(e) }));
    } finally {
      if (loading.current.get(id) === token) loading.current.delete(id);
    }
  }, [tp]);

  const create = useCallback(async (prompt: string, title?: string, start = true, extra: TaskModeParams & { images?: { name: string; mime: string; dataBase64: string }[] } = {}): Promise<{ id?: string; task?: Task; error?: string; warnings?: string[] }> => {
    try {
      const params: Record<string, unknown> = { prompt: prompt.trim() };
      if (title?.trim()) params.title = title.trim();
      if (extra.mode) params.mode = extra.mode;
      if (extra.confirmAllowAll) params.confirmAllowAll = true;
      if (extra.images?.length) params.images = extra.images;
      const r = await tp.request("tasks.create", params);
      const id = r?.id ?? r?.task?.id;
      if (typeof id !== "string" || !id) return { error: "Task creation could not be confirmed. Check Tasks before retrying." };
      const warnings: string[] = Array.isArray(r?.warnings) ? r.warnings.map(String) : []; // dry-run problems with @ mentions in the prompt
      if (r?.task) dispatch({ type: "update", task: r.task });
      if (start && id) {
        try {
          const s = await tp.request("tasks.start", { id });
          if (s?.task) dispatch({ type: "update", task: s.task });
        } catch (e) {
          // Created but could not start (for example the 3-task cap): keep it as a queued task the user can start later.
          void reload();
          return { id, task: r?.task, error: "Task created. Check its status before retrying Start. " + friendlyTaskError(e), warnings };
        }
      }
      return { id, task: r?.task, warnings };
    } catch (e) { return { error: friendlyTaskError(e) }; }
  }, [tp, reload]);

  const act = useCallback(async (method: string, params: object): Promise<string | null> => {
    try {
      const r = await tp.request(method, params);
      if (r?.task) dispatch({ type: "update", task: r.task });
      return null;
    } catch (e) { void reload(); return friendlyTaskError(e); }
  }, [tp, reload]);

  const start = useCallback((id: string) => act("tasks.start", { id }), [act]);
  const cancel = useCallback((id: string) => act("tasks.cancel", { id }), [act]);
  const rename = useCallback((id: string, title: string) => act("tasks.rename", { id, title }), [act]);
  /** Change the mode of a queued or running task. `confirmed` = the Allow all confirmation was accepted. */
  const setMode = useCallback(async (id: string, mode: Mode, confirmed = false): Promise<string | null> => {
    const p = setModeParams(id, mode, confirmed);
    if ("error" in p) return p.error;
    const revision = workspaceRevision.current;
    try {
      const response = await tp.request("tasks.setMode", p);
      if (workspaceRevision.current !== revision) return "The workspace changed before the mode was confirmed.";
      if (response?.ok !== true || response?.task?.id !== id || response.task.mode !== mode) return "The task did not confirm the mode change.";
      dispatch({ type: "update", task: response.task });
      return null;
    } catch (e) {
      if (workspaceRevision.current === revision) void reload();
      return friendlyTaskError(e);
    }
  }, [tp, reload]);
  const remove = useCallback(async (id: string) => {
    const err = await act("tasks.delete", { id });
    if (!err) dispatch({ type: "remove", id });
    return err;
  }, [act]);

  return { ...state, detailErrors, reload, loadDetail, create, start, cancel, rename, setMode, remove };
}

/* ---------- approvals that belong to a task (permission / question / plan with taskId) ---------- */

export interface TaskInbox {
  perms: Perm[];
  permissionDelivery?: Record<string, "sending" | "uncertain" | "not-sent">;
  questions: QEntry[];
  plans: PlanEntry[];
  /** pending approvals per task id (permissions + questions + plans) */
  counts: Record<string, number>;
  replyPerm: (p: Perm, decision: string) => void;
  previewPerm: (id: string, patch: any) => Promise<unknown>;
  revisePerm: (p: Perm, feedback: any) => Promise<void>;
  answerQuestion: (id: string, a: QAnswer) => void;
  replyPlan: (id: string, d: PlanDecision, feedback?: string) => void;
  error: string | null;
}

export function countsByTask(perms: Perm[], questions: QEntry[], plans: PlanEntry[]): Record<string, number> {
  const c: Record<string, number> = {};
  const add = (id?: string) => { if (id) c[id] = (c[id] ?? 0) + 1; };
  perms.forEach((p) => add(p.taskId));
  questions.forEach((q) => { if (q.status === "pending") add(q.req.taskId); });
  plans.forEach((p) => { if (p.status === "pending") add(p.req.taskId); });
  return c;
}

export function useTaskInbox(tp: Transport): TaskInbox {
  const [perms, setPerms] = useState<Perm[]>([]);
  const [qs, dq] = useReducer(reduceQuestions, EMPTY_QUESTIONS);
  const [ps, dp] = useReducer(reducePlans, EMPTY_PLANS);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(new Set<string>());
  const permissionReplies = useRef(new Map<string, symbol | "uncertain">());
  const [permissionDelivery, setPermissionDelivery] = useState<Record<string, "sending" | "uncertain" | "not-sent">>({});
  const clearPermission = useCallback((id: string) => {
    permissionReplies.current.delete(id);
    setPerms(p => p.filter(x => x.id !== id));
    setPermissionDelivery(previous => { const next = { ...previous }; delete next[id]; return next; });
  }, []);

  useEffect(() => tp.onEvent((ev, d) => {
    switch (ev) {
      case "permission.request": if (d?.taskId && d?.id) setPerms((p) => (p.some((x) => x.id === d.id) ? p : [...p, d as Perm])); break;
      case "permission.cancel": if (typeof d?.id === "string") clearPermission(d.id); break;
      case "question.request": { const r = normalizeRequest(d); if (r?.taskId) dq({ type: "request", req: r }); break; }
      case "question.cancel": if (typeof d?.id === "string") dq({ type: "cancel", id: d.id }); break;
      case "plan.request": { const r = normalizePlan(d); if (r?.taskId) dp({ type: "request", req: r }); break; }
      case "plan.resolved": { const trace = normalizePlanTrace(d); if (d?.taskId && trace) dp(trace); break; }
      case "plan.cancel": if (typeof d?.id === "string") dp({ type: "cancel", id: d.id }); break;
      case "workspace": permissionReplies.current.clear(); setPermissionDelivery({}); setPerms([]); setError(null); dq({ type: "reset" }); dp({ type: "reset" }); break;
    }
  }), [tp, clearPermission]);

  const replyPerm = useCallback((p: Perm, decision: string) => {
    if (permissionReplies.current.has(p.id)) return;
    const token = Symbol(p.id);
    permissionReplies.current.set(p.id, token);
    setError(null);
    setPermissionDelivery(previous => ({ ...previous, [p.id]: "sending" }));
    const params = decision === "allow-prefix" && p.prefix ? { id: p.id, decision, prefix: p.prefix } : { id: p.id, decision };
    void tp.request("permission.reply", params).then(receipt => {
      if (permissionReplies.current.get(p.id) !== token) return;
      if (receipt?.ok !== true) throw new Error("The decision was not confirmed.");
      clearPermission(p.id);
    }).catch(error => {
      if (permissionReplies.current.get(p.id) !== token) return;
      const notSent = error instanceof RpcError && error.code === "not_sent";
      if (notSent) permissionReplies.current.delete(p.id);
      else permissionReplies.current.set(p.id, "uncertain");
      setPermissionDelivery(previous => ({ ...previous, [p.id]: notSent ? "not-sent" : "uncertain" }));
    });
  }, [tp, clearPermission]);
  const previewPerm = useCallback(async (id: string, patch: unknown) => (await tp.request("permission.preview", { id, patch }))?.preview, [tp]);
  const revisePerm = useCallback(async (p: Perm, feedback: unknown) => {
    await tp.request("permission.reply", { id: p.id, decision: "revise", feedback });
    setPerms((x) => x.map((y) => (y.id === p.id ? { ...y, revised: (feedback as any)?.text ?? "" } : y)));
  }, [tp]);

  const answerQuestion = useCallback((id: string, a: QAnswer) => {
    if (inflight.current.has(id)) return;
    inflight.current.add(id);
    dq({ type: "sending", id, answer: a });
    tp.request("question.reply", { id, answer: a })
      .then(() => dq({ type: "answered", id, answer: a }))
      .catch((e) => dq({ type: "failed", id, message: String(e?.message ?? e ?? "request failed") }))
      .finally(() => inflight.current.delete(id));
  }, [tp]);

  const replyPlan = useCallback((id: string, decision: PlanDecision, feedback?: string) => {
    if (inflight.current.has(id)) return;
    if (decision === "revise" && !canRevise(feedback ?? "")) return;
    inflight.current.add(id);
    dp({ type: "sending", id });
    const params = decision === "revise" ? { id, decision, feedback: feedback!.trim() } : { id, decision };
    tp.request("plan.reply", params)
      .then(() => dp({ type: "resolved", id, decision, feedback: params.feedback as string | undefined }))
      .catch((e) => dp({ type: "failed", id, message: String(e?.message ?? e ?? "request failed") }))
      .finally(() => inflight.current.delete(id));
  }, [tp]);

  return { perms, permissionDelivery, questions: qs.entries, plans: ps.entries, counts: countsByTask(perms, qs.entries, ps.entries), replyPerm, previewPerm, revisePerm, answerQuestion, replyPlan, error };
}
