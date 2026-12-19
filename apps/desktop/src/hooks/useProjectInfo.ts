import { useEffect, useState } from "react";
import type { Transport } from "../transport.js";
import { useTransport } from "./useTransport.js";

/** What `project.info` tells us that the workbench shows (all optional: older backends answer less or not at all). */
export interface ProjectInfo {
  cwd?: string; os?: string; shell?: string;
  git?: { branch?: string; staged?: number; modified?: number; untracked?: number; deleted?: number; conflicts?: number; clean?: boolean };
}

export function normalizeProjectInfo(r: any): ProjectInfo | null {
  if (!r || typeof r !== "object") return null;
  const g = r.git && typeof r.git === "object" ? r.git : undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    cwd: typeof r.cwd === "string" ? r.cwd : undefined, os: typeof r.os === "string" ? r.os : undefined, shell: typeof r.shell === "string" ? r.shell : undefined,
    git: g && typeof g.branch === "string" && g.branch ? { branch: g.branch, staged: n(g.staged), modified: n(g.modified), untracked: n(g.untracked), deleted: n(g.deleted), conflicts: n(g.conflicts), clean: g.clean === true } : undefined,
  };
}
/** True when the working tree has anything uncommitted. */
export const gitDirty = (g: NonNullable<ProjectInfo["git"]>) => g.clean === false || (g.staged ?? 0) + (g.modified ?? 0) + (g.untracked ?? 0) + (g.deleted ?? 0) + (g.conflicts ?? 0) > 0;

export function projectInfoReader(tp: Pick<Transport, "request">, publish: (info: ProjectInfo | null) => void) {
  let revision = 0;
  return async (workspaceChanged = false) => {
    const ticket = ++revision;
    if (workspaceChanged) publish(null);
    try {
      const result = await tp.request("project.info", {});
      if (ticket === revision) publish(normalizeProjectInfo(result));
    } catch {
      if (ticket === revision) publish(null);
    }
  };
}

interface Entry { info: ProjectInfo | null; listeners: Set<() => void>; started: boolean }
const cache = new WeakMap<Transport, Entry>();
function entry(tp: Transport): Entry {
  let e = cache.get(tp);
  if (!e) {
    e = { info: null, listeners: new Set(), started: false };
    cache.set(tp, e);
  }
  const en = e;
  if (!en.started) {
    en.started = true;
    const load = projectInfoReader(tp, info => { en.info = info; en.listeners.forEach(l => l()); });
    void load();
    tp.onEvent((ev) => { if (ev === "workspace") void load(true); else if (ev === "chat.done") void load(); });
  }
  return en;
}

/** Shared (one request per transport, refreshed after turns and workspace switches). */
export function useProjectInfo(): ProjectInfo | null {
  const tp = useTransport();
  const e = entry(tp);
  const [, tick] = useState(0);
  useEffect(() => { const l = () => tick((n) => n + 1); e.listeners.add(l); return () => { e.listeners.delete(l); }; }, [e]);
  return e.info;
}
