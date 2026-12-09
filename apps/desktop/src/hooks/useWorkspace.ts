import { useCallback, useEffect, useRef, useState } from "react";
import type { Transport } from "../transport.js";
import { isUnsupported } from "../transport.js";
import type { SessionInfo, Workspace } from "../lib/types.js";

export type BackendState = "connecting" | "ready" | "offline";

/** Workspace folder, conversation list and backend liveness. All calls degrade gracefully on older backends. */
export function useWorkspace(tp: Transport) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [backend, setBackend] = useState<BackendState>("connecting");
  const [pendingChanges, setPendingChanges] = useState(0);
  const refreshId = useRef(0);

  const answered = useCallback((e?: unknown) => {
    // Any reply (even "unknown method") proves the sidecar is alive; only a timeout means it is not.
    setBackend(e && !isUnsupported(e) && (e as any).code === "timeout" ? "offline" : "ready");
  }, []);

  const refreshSessions = useCallback(() => {
    tp.request<SessionInfo[]>("sessions.list").then((r) => { setSessions(Array.isArray(r) ? r : []); answered(); }, answered);
  }, [tp, answered]);

  const refreshWorkspace = useCallback(() => {
    const id = ++refreshId.current;
    tp.request<Workspace>("workspace.get").then((r) => {
      if (id === refreshId.current) setWorkspace(r);
      answered();
    }, answered);
  }, [tp, answered]);

  useEffect(() => { refreshWorkspace(); refreshSessions(); }, [refreshWorkspace, refreshSessions]);
  useEffect(() => tp.onEvent((ev) => { if (ev === "session") refreshSessions(); if (ev === "text") setBackend("ready"); }), [tp, refreshSessions]);

  const changeWorkspace = useCallback(async (path: string) => {
    setPendingChanges((n) => n + 1);
    try {
      const r = await tp.request<Workspace>("workspace.set", { path });
      setWorkspace(r);
      refreshWorkspace();
      refreshSessions();
      return r;
    } finally {
      setPendingChanges((n) => n - 1);
    }
  }, [tp, refreshWorkspace, refreshSessions]);

  return { workspace, sessions, backend, changingWorkspace: pendingChanges > 0, refreshSessions, refreshWorkspace, changeWorkspace };
}
