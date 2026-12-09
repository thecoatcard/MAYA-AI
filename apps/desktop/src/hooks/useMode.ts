import { useCallback, useEffect, useReducer, useRef } from "react";
import { isUnsupported, type Transport } from "../transport.js";
import { isMode, type Mode } from "../lib/modes.js";

export interface ModeState { mode: Mode; reason?: string; /** the backend has no mode support */ unsupported: boolean; pending?: Mode; error?: string }
export const INITIAL_MODE: ModeState = { mode: "manual", unsupported: false };

export type ModeAction =
  | { type: "event"; mode: unknown; reason?: unknown }
  | { type: "pending"; mode: Mode }
  | { type: "failed"; message: string; unsupported?: boolean }
  | { type: "reset" };

export function reduceMode(s: ModeState, a: ModeAction): ModeState {
  switch (a.type) {
    case "event":
      if (!isMode(a.mode)) return s;
      return { mode: a.mode, reason: typeof a.reason === "string" ? a.reason : undefined, unsupported: false, pending: undefined, error: undefined };
    case "pending": return { ...s, pending: a.mode, error: undefined };
    case "failed": return { ...s, pending: undefined, error: a.message, unsupported: a.unsupported ? true : s.unsupported };
    case "reset": return INITIAL_MODE;
  }
}

/** Current permission mode: loaded with mode.get, kept in sync by `mode` events, changed with mode.set. */
export function useMode(tp: Transport, onError?: (m: string) => void) {
  const [state, dispatch] = useReducer(reduceMode, INITIAL_MODE);
  const err = useRef(onError);
  err.current = onError;

  useEffect(() => {
    let alive = true;
    const load = () => tp.request("mode.get", {}).then(
      (r) => { if (alive) dispatch({ type: "event", mode: r?.mode }); },
      (e) => { if (alive && isUnsupported(e)) dispatch({ type: "failed", message: "", unsupported: true }); },
    );
    void load();
    const off = tp.onEvent((ev, d) => {
      if (ev === "mode") dispatch({ type: "event", mode: d?.mode, reason: d?.reason });
      else if (ev === "workspace") void load(); // each workspace has its own mode
    });
    return () => { alive = false; off(); };
  }, [tp]);

  const setMode = useCallback(async (mode: Mode) => {
    dispatch({ type: "pending", mode });
    try {
      const r = await tp.request("mode.set", { mode });
      dispatch({ type: "event", mode: r?.mode ?? mode, reason: "user" });
    } catch (e: any) {
      const message = String(e?.message ?? e);
      dispatch({ type: "failed", message, unsupported: isUnsupported(e) });
      err.current?.(`Could not change mode: ${message}`);
    }
  }, [tp]);

  return { ...state, setMode };
}
