import { useCallback, useEffect, useReducer, useRef } from "react";
import { isUnsupported, type Transport } from "../transport.js";

/**
 * Background jobs (long-running shell commands). The sidecar methods `jobs.list` / `jobs.kill` / `jobs.output` and the
 * `job` event may not exist yet: every call is tolerant and `available` stays false until something answers.
 */
export type JobStatus = "running" | "exited" | "failed" | "killed";
export interface Job { id: string; command: string; status: JobStatus; startedAt?: number; endedAt?: number; exitCode?: number | null; tail?: string; tailCursor?: number }
export interface JobsState { jobs: Job[]; /** the backend answered at least once */ available: boolean; checked: boolean; loadError?: "unsupported" | "temporary" }
export const EMPTY_JOBS: JobsState = { jobs: [], available: false, checked: false };
export const MAX_TAIL = 6000;

export type JobsAction =
  | { type: "list"; jobs: unknown; concurrent?: unknown[] }
  | { type: "reset" }
  | { type: "event"; data: unknown }
  | { type: "output"; id: string; text: string; cursor?: number }
  | { type: "unavailable"; unsupported?: boolean };

export function normalizeStatus(v: unknown): JobStatus {
  const s = String(v ?? "").toLowerCase();
  if (s === "running" || s === "started" || s === "active") return "running";
  if (s === "killed" || s === "stopped" || s === "cancelled" || s === "canceled") return "killed";
  if (s === "failed" || s === "error") return "failed";
  return "exited";
}

const numOr = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const outputCursor = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const clip = (s: string) => (s.length > MAX_TAIL ? s.slice(s.length - MAX_TAIL) : s);

export function normalizeJob(d: any): Job | null {
  const id = d?.id !== undefined && d?.id !== null && d.id !== "" ? String(d.id) : "";
  if (!id) return null;
  const tail = typeof d.tail === "string" ? d.tail : typeof d.output === "string" ? d.output : undefined;
  return {
    id, command: String(d.command ?? d.title ?? d.name ?? id), status: normalizeStatus(d.status),
    startedAt: numOr(d.startedAt), endedAt: numOr(d.endedAt ?? d.finishedAt),
    exitCode: d.exitCode === null ? null : numOr(d.exitCode), tail: tail === undefined ? undefined : clip(tail),
  };
}

const upsert = (jobs: Job[], j: Job): Job[] => {
  const i = jobs.findIndex((x) => x.id === j.id);
  if (i < 0) return [j, ...jobs];
  const merged = { ...jobs[i]!, ...j, tail: j.tail ?? jobs[i]!.tail, tailCursor: jobs[i]!.tailCursor };
  return jobs.map((x, k) => (k === i ? merged : x));
};

export function reduceJobs(s: JobsState, a: JobsAction): JobsState {
  switch (a.type) {
    case "reset": return EMPTY_JOBS;
    case "list": {
      const raw = Array.isArray(a.jobs) ? a.jobs : Array.isArray((a.jobs as any)?.jobs) ? (a.jobs as any).jobs : null;
      if (!raw) return { ...s, checked: true, loadError: "temporary" };
      const jobs: Job[] = raw.map(normalizeJob).filter((j: Job | null): j is Job => !!j);
      const current = new Map(s.jobs.map(job => [job.id, job]));
      const snapshot: JobsState = { jobs: jobs.map(job => ({ ...job, tail: current.get(job.id)?.tail ?? job.tail, tailCursor: current.get(job.id)?.tailCursor })), available: true, checked: true };
      return (a.concurrent ?? []).reduce<JobsState>((next, data) => reduceJobs(next, { type: "event", data }), snapshot);
    }
    case "event": {
      const ev = a.data as any;
      // Sidecar shapes: {type:"started"|"exited", job: JobInfo} and {type:"output", jobId, text, cursor}.
      if (ev?.type === "output" && typeof ev.jobId === "string") {
        const text = typeof ev.text === "string" ? ev.text : "";
        if (!text || !s.jobs.some((j) => j.id === ev.jobId)) return s;
        const cursor = outputCursor(ev.cursor);
        return { ...s, available: true, jobs: s.jobs.map(j => {
          if (j.id !== ev.jobId) return j;
          if (j.tailCursor !== undefined && cursor !== undefined && cursor <= j.tailCursor) return j;
          const overlap = cursor !== undefined && j.tailCursor !== undefined ? Math.max(0, j.tailCursor - (cursor - text.length)) : 0;
          return { ...j, tail: clip((j.tail ?? "") + text.slice(overlap)), tailCursor: cursor ?? j.tailCursor };
        }) };
      }
      const j = normalizeJob((a.data as any)?.job ?? a.data);
      return j ? { jobs: upsert(s.jobs, j), available: true, checked: true } : s;
    }
    case "output": return { ...s, jobs: s.jobs.map(j => {
      if (j.id !== a.id || (j.tailCursor !== undefined && (a.cursor === undefined || a.cursor < j.tailCursor))) return j;
      return { ...j, tail: clip(a.text), tailCursor: a.cursor };
    }) };
    case "unavailable": return { ...s, checked: true, loadError: a.unsupported ? "unsupported" : "temporary" };
  }
}

export const runningCount = (jobs: Job[]) => jobs.filter((j) => j.status === "running").length;

export function useJobs(tp: Transport) {
  const [state, dispatch] = useReducer(reduceJobs, EMPTY_JOBS);
  const alive = useRef(true);
  const listRead = useRef<{ concurrent: unknown[] } | undefined>(undefined);
  const workspaceGeneration = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; listRead.current = undefined; }; }, []);

  const reload = useCallback(async () => {
    const ticket = { concurrent: [] as unknown[] };
    listRead.current = ticket;
    try {
      const r = await tp.request("jobs.list", {});
      if (alive.current && listRead.current === ticket) dispatch({ type: "list", jobs: r, concurrent: ticket.concurrent });
    } catch (error) {
      if (alive.current && listRead.current === ticket) dispatch({ type: "unavailable", unsupported: isUnsupported(error) });
    } finally { if (listRead.current === ticket) listRead.current = undefined; }
  }, [tp]);

  useEffect(() => {
    void reload();
    return tp.onEvent((ev, d) => {
      if (ev === "job" || ev === "job.update") {
        const queued = listRead.current?.concurrent;
        if (d?.type !== "output" && queued) {
          queued.push(d);
          if (queued.length > 100) queued.shift();
        }
        dispatch({ type: "event", data: d });
      } else if (ev === "workspace") {
        workspaceGeneration.current++;
        dispatch({ type: "reset" });
        void reload();
      }
    });
  }, [tp, reload]);

  const kill = useCallback(async (id: string) => {
    try {
      const receipt = await tp.request("jobs.kill", { id });
      if (receipt?.ok !== true || receipt.job?.id !== id || normalizeStatus(receipt.job.status) === "running") {
        throw new Error("Job stop not confirmed.");
      }
      dispatch({ type: "event", data: { job: receipt.job } });
    } finally { void reload(); }
  }, [tp, reload]);

  const refreshOutput = useCallback(async (id: string) => {
    const generation = workspaceGeneration.current;
    try {
      const r = await tp.request("jobs.output", { id });
      const text = typeof r === "string" ? r : typeof r?.text === "string" ? r.text : typeof r?.output === "string" ? r.output : null;
      if (text !== null && alive.current && workspaceGeneration.current === generation) dispatch({ type: "output", id, text, cursor: outputCursor(r?.cursor) });
    } catch { /* optional method: keep whatever tail the events carried */ }
  }, [tp]);

  return { ...state, reload, kill, refreshOutput };
}
