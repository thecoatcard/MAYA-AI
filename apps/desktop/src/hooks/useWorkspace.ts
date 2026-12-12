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
  const sessionsId = useRef(0);

  const answered = useCallback((e?: unknown) => {
    setBackend(e && !isUnsupported(e) && ["timeout", "disconnected"].includes((e as any).code) ? "offline" : "ready");
  }, []);

  const refreshSessions = useCallback(() => {
    const id = ++sessionsId.current;
    tp.request<SessionInfo[]>("sessions.list").then((r) => {
      if (id !== sessionsId.current) return;
      setSessions(Array.isArray(r) ? r : []); answered();
    }, (e) => { if (id === sessionsId.current) answered(e); });
  }, [tp, answered]);

  const refreshWorkspace = useCallback(() => {
    const id = ++refreshId.current;
    tp.request<Workspace>("workspace.get").then((r) => {
      if (id === refreshId.current) { setWorkspace(r); answered(); }
    }, (e) => { if (id === refreshId.current) answered(e); });
  }, [tp, answered]);

  useEffect(() => { refreshWorkspace(); refreshSessions(); }, [refreshWorkspace, refreshSessions]);
  useEffect(() => tp.onEvent((ev, d) => {
    if (ev === "session") refreshSessions();
    if (ev === "transport.disconnected") {
      ++refreshId.current; ++sessionsId.current;
      setBackend("offline");
    }
    if (ev === "transport.ready") { setBackend("connecting"); refreshWorkspace(); refreshSessions(); }
    if (ev === "text") setBackend("ready");
    if (ev === "workspace" && d && typeof d.cwd === "string") {
      ++refreshId.current;
      if (!d.trustOnly) { ++sessionsId.current; setSessions([]); }
      setWorkspace((prev) => ({ ...(prev ?? {}), cwd: d.cwd, name: String(d.name ?? prev?.name ?? ""), ...(typeof d.trusted === "boolean" ? { trusted: d.trusted } : {}) }));
    }
  }), [tp, refreshSessions, refreshWorkspace]);

  const setWorkspaceTrust = useCallback(async (trusted: boolean) => {
    const r = await tp.request<Workspace>("workspace.trust", { trusted });
    setWorkspace((prev) => ({ ...(prev ?? {}), ...r }));
    return r;
  }, [tp]);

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

  return { workspace, sessions, backend, changingWorkspace: pendingChanges > 0, refreshSessions, refreshWorkspace, changeWorkspace, setWorkspaceTrust };
}
