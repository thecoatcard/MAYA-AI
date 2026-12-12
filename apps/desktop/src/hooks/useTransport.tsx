import { createContext, useCallback, useContext, useEffect, useRef, useState, type DependencyList } from "react";
import { isUnsupported, type Transport } from "../transport.js";

export const TransportContext = createContext<Transport | null>(null);
export function useTransport(): Transport {
  const t = useContext(TransportContext);
  if (!t) throw new Error("TransportContext missing");
  return t;
}

/** Subscribe to one backend event for the component lifetime. */
export function useEvent(event: string, cb: (data: any) => void) {
  const tp = useTransport();
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => tp.onEvent((ev, d) => { if (ev === event) ref.current(d); }), [tp, event]);
}

export interface RequestState<T> { data: T | undefined; error: string | null; unsupported: boolean; loading: boolean; reload: () => void; setData: (v: T | ((p: T | undefined) => T)) => void }

/** Load data via request(); unknown/unsupported methods and failures become a state, never a crash. */
export function useRequest<T>(method: string, params?: unknown, deps: DependencyList = [], enabled = true): RequestState<T> {
  const tp = useTransport();
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  useEffect(() => {
    if (!enabled) { setLoading(false); return; }
    let alive = true;
    setLoading(true);
    tp.request<T>(method, paramsRef.current).then(
      (r) => { if (alive) { setData(r); setError(null); setUnsupported(false); setLoading(false); } },
      (e) => { if (alive) { setUnsupported(isUnsupported(e)); setError(String(e?.message ?? e)); setLoading(false); } },
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tp, method, tick, enabled, ...deps]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, unsupported, loading, reload, setData: setData as RequestState<T>["setData"] };
}
