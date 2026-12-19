import { useEffect, useRef, useState } from "react";
import { isUnsupported, type Transport } from "../transport.js";
import { useTransport } from "./useTransport.js";

type IndexStatus = {
  cwd: string;
  state: "idle" | "indexing" | "disabled" | "refused" | "error";
  mode?: "semantic" | "lexical";
  files?: number;
  chunks?: number;
  embedded?: number;
  provider?: string;
  message?: string;
};

export interface IndexView {
  status?: IndexStatus;
  loading: boolean;
  statusError?: string;
  statusUnsupported?: boolean;
  reindexing?: boolean;
  reindexError?: string;
  reindexUnsupported?: boolean;
}

const initial: IndexView = { loading: true };
const statusError = (error: unknown) => error instanceof Error ? error.message : String(error);

export function canReindex(view: IndexView): boolean {
  const state = view.status?.state;
  return !view.loading && !view.reindexing && !view.reindexUnsupported
    && (state === "idle" || state === "error" || state === "refused");
}

/** One subscription per visit to a folder's settings. Events supersede in-flight snapshots. */
export function watchWorkspaceIndex(tp: Transport, cwd: string, update: (view: IndexView) => void) {
  let view = initial;
  let active = true;
  let eventRevision = 0;
  let refreshRevision = 0;
  const publish = (patch: Partial<IndexView>) => {
    view = { ...view, ...patch };
    update(view);
  };
  const accept = (status: IndexStatus) => publish({ status, loading: false, statusError: undefined, statusUnsupported: false });
  const mismatch = "The active folder changed while reading the index status.";
  const unsubscribe = tp.onEvent((event, data) => {
    if (!active) return;
    if (event === "workspace" && typeof data?.cwd === "string" && data.cwd !== cwd) {
      active = false;
      view = initial;
      update(view);
    } else if (event === "rag.status" && data?.cwd === cwd) {
      eventRevision++;
      accept(data);
    }
  });

  const refresh = async () => {
    if (!active) return;
    publish({ loading: true, statusError: undefined, statusUnsupported: false });
    const revision = eventRevision;
    const ticket = ++refreshRevision;
    const current = () => active && revision === eventRevision && ticket === refreshRevision;
    try {
      const result = await tp.request<IndexStatus>("rag.status", {});
      if (!current()) return;
      if (result?.cwd === cwd) accept(result);
      else publish({ status: undefined, loading: false, statusError: mismatch });
    } catch (error) {
      if (!current()) return;
      publish({ status: undefined, loading: false, statusError: statusError(error), statusUnsupported: isUnsupported(error) });
    }
  };

  const reindex = async (full = false) => {
    if (!active || !canReindex(view)) return;
    publish({ reindexing: true, reindexError: undefined });
    const revision = eventRevision;
    try {
      const result = await tp.request<IndexStatus>("rag.reindex", full ? { full: true } : {});
      if (!active) return;
      if (result?.cwd !== cwd) publish({ status: undefined, statusError: mismatch });
      else if (revision === eventRevision) accept(result);
    } catch (error) {
      if (!active) return;
      publish({ reindexError: statusError(error), reindexUnsupported: isUnsupported(error) });
    } finally {
      if (active) publish({ reindexing: false });
    }
  };

  void refresh();
  return { refresh, reindex, dispose: () => { active = false; unsubscribe(); } };
}

/** The caller keys the section by cwd so switching folders clears all previous state. */
export function useWorkspaceIndex(cwd: string) {
  const tp = useTransport();
  const [view, setView] = useState(initial);
  const controls = useRef<ReturnType<typeof watchWorkspaceIndex> | null>(null);
  useEffect(() => {
    const watch = watchWorkspaceIndex(tp, cwd, setView);
    controls.current = watch;
    return () => {
      controls.current = null;
      watch.dispose();
    };
  }, [tp, cwd]);

  return {
    ...view,
    refresh: () => void controls.current?.refresh(),
    reindex: (full = false) => void controls.current?.reindex(full),
  };
}
