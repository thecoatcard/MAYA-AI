import { useCallback, useEffect, useRef, useState } from "react";
import type { Transport } from "../transport.js";
import { RpcError } from "../transport.js";
import type { SessionInfo, Workspace } from "../lib/types.js";

export type BackendState = "connecting" | "ready" | "offline";
export type HistoryState = "loading" | "ready" | "unavailable";

export function rejectedBackendState(error: unknown): BackendState {
  // A remote rejection came from the sidecar. Local IPC failures do not prove it is reachable.
  return error instanceof RpcError && error.code === "remote" ? "ready" : "offline";
}

/** Workspace folder, conversation list and backend liveness. All calls degrade gracefully on older backends. */
export function useWorkspace(tp: Transport) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [backend, setBackend] = useState<BackendState>("connecting");
  const [pendingChanges, setPendingChanges] = useState(0);
  const refreshId = useRef(0);
  const historyId = useRef(0);
  const folder = useRef<string | null>(null);
  const [historyState, setHistoryState] = useState<HistoryState>("loading");

  const answered = useCallback((e?: unknown) => {
    const state: BackendState = e === undefined ? "ready" : rejectedBackendState(e);
    setBackend(state);
    return state;
  }, []);

  const refreshSessions = useCallback(() => {
    const id = ++historyId.current;
    setHistoryState("loading");
    void tp.request<SessionInfo[]>("sessions.list").then((r) => {
      if (id !== historyId.current) return;
      if (!Array.isArray(r)) { setHistoryState("unavailable"); return; }
      setSessions(r);
      setHistoryState("ready");
    }, () => {
      if (id !== historyId.current) return;
      setHistoryState("unavailable");
    });
  }, [tp]);

  const changedFolder = useCallback((cwd: string) => {
    if (folder.current === cwd) return;
    const before = folder.current;
    folder.current = cwd;
    if (before === null) return;
    historyId.current++;
    setSessions([]);
    refreshSessions();
  }, [refreshSessions]);

  const refreshWorkspace = useCallback(() => {
    const id = ++refreshId.current;
    return tp.request<Workspace>("workspace.get").then((r) => {
      if (id !== refreshId.current) return;
      if (r && typeof r.cwd === "string") {
        changedFolder(r.cwd);
        setWorkspace(r);
      }
      return answered();
    }, (e) => id === refreshId.current ? answered(e ?? new Error("Unconfirmed workspace response")) : undefined);
  }, [tp, answered, changedFolder]);

  useEffect(() => {
    refreshWorkspace();
    refreshSessions();
    return () => { refreshId.current++; historyId.current++; };
  }, [refreshWorkspace, refreshSessions]);
  useEffect(() => tp.onEvent((ev, d) => {
    if (ev === "session") refreshSessions();
    if (ev === "text") { refreshId.current++; setBackend("ready"); }
    if (ev === "workspace" && d && typeof d.cwd === "string") {
      refreshId.current++;
      setBackend("ready");
      changedFolder(d.cwd);
      setWorkspace((prev) => ({ ...(prev ?? {}), cwd: d.cwd, name: String(d.name ?? prev?.name ?? ""), ...(typeof d.trusted === "boolean" ? { trusted: d.trusted } : {}) }));
    }
  }), [tp, refreshSessions, changedFolder]);

  const setWorkspaceTrust = useCallback(async (trusted: boolean) => {
    const r = await tp.request<Workspace>("workspace.trust", { trusted });
    setWorkspace((prev) => ({ ...(prev ?? {}), ...r }));
    return r;
  }, [tp]);

  const changeWorkspace = useCallback(async (path: string) => {
    setPendingChanges((n) => n + 1);
    try {
      const r = await tp.request<Workspace>("workspace.set", { path });
      if (!r || typeof r.cwd !== "string" || !r.cwd) throw new Error("The working folder was not confirmed.");
      changedFolder(r.cwd);
      setWorkspace(r);
      refreshWorkspace();
      refreshSessions();
      return r;
    } finally {
      setPendingChanges((n) => n - 1);
    }
  }, [tp, refreshWorkspace, refreshSessions, changedFolder]);

  return { workspace, sessions, historyState, backend, changingWorkspace: pendingChanges > 0, refreshSessions, refreshWorkspace, changeWorkspace, setWorkspaceTrust };
}
