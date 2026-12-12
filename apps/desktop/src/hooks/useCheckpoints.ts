import { useCallback, useEffect, useReducer, useRef } from "react";
import { isUnsupported, type Transport } from "../transport.js";

/** Undo: checkpoint.list (newest first) and checkpoint.restore (also reverts every NEWER checkpoint). */
export interface Checkpoint { id: string; createdAt: number; label: string; files: number; bytes: number; skipped: number }
export interface CheckpointsState { items: Checkpoint[]; loaded: boolean; unsupported: boolean; error?: string }
export const EMPTY_CHECKPOINTS: CheckpointsState = { items: [], loaded: false, unsupported: false };

export type CheckpointAction = { type: "list"; data: unknown } | { type: "failed"; message: string; unsupported: boolean };

export function normalizeCheckpoint(d: any): Checkpoint | null {
  const id = typeof d?.id === "string" && d.id ? d.id : "";
  if (!id) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const created = typeof d.createdAt === "string" ? Date.parse(d.createdAt) : num(d.createdAt);
  return { id, createdAt: created, label: typeof d.label === "string" && d.label.trim() ? d.label.trim() : "Agent turn", files: num(d.files), bytes: num(d.bytes), skipped: Array.isArray(d.skipped) ? d.skipped.length : 0 };
}

export function reduceCheckpoints(s: CheckpointsState, a: CheckpointAction): CheckpointsState {
  if (a.type === "failed") return { ...s, loaded: true, unsupported: a.unsupported, error: a.unsupported ? undefined : a.message };
  const raw = (a.data as any)?.checkpoints;
  const items = (Array.isArray(raw) ? raw : []).map(normalizeCheckpoint).filter((c: Checkpoint | null): c is Checkpoint => !!c);
  return { items, loaded: true, unsupported: false };
}

/** How many newer checkpoints a restore of `id` also undoes (list is newest first). */
export function newerCount(items: Checkpoint[], id: string): number {
  const i = items.findIndex((c) => c.id === id);
  return i < 0 ? 0 : i;
}

export function useCheckpoints(tp: Transport) {
  const [state, dispatch] = useReducer(reduceCheckpoints, EMPTY_CHECKPOINTS);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const reload = useCallback(() => tp.request("checkpoint.list", {}).then(
    (r) => { if (alive.current) dispatch({ type: "list", data: r }); },
    (e) => { if (alive.current) dispatch({ type: "failed", message: String(e?.message ?? e), unsupported: isUnsupported(e) }); },
  ), [tp]);

  useEffect(() => {
    void reload();
    // A finished turn / task creates a checkpoint, a workspace switch loads another list.
    return tp.onEvent((ev) => { if (ev === "chat.done" || ev === "workspace" || ev === "task.update" || ev === "transport.ready") void reload(); });
  }, [tp, reload]);

  const restore = useCallback(async (id: string): Promise<string[]> => {
    try {
      const r = await tp.request("checkpoint.restore", { id });
      return Array.isArray(r?.restored) ? r.restored.map(String) : [];
    } finally { void reload(); }
  }, [tp, reload]);

  return { ...state, reload, restore };
}
