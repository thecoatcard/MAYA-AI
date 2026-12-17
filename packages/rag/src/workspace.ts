import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { redactSecrets } from "@coatcard/core";
import type { Embedder } from "./embed.js";
import { runIndex, type IndexOptions, type IndexResult, type Progress } from "./indexer.js";
import { RagStore } from "./store.js";

/** Per-workspace shared state: one open DB and at most one indexing run at a time (in this process). */
export interface Workspace {
  cwd: string;
  store: RagStore;
  running?: Promise<IndexResult>;
  ctl?: AbortController;
  progress?: Progress;
  last?: IndexResult;
  lastError?: string;
  lastCheck: number;
  indexingScoped?: boolean;
  closing?: boolean;
}

const registry = new Map<string, Workspace>();
const closing = new WeakMap<Workspace, Promise<void>>();
const requests = new WeakMap<Workspace, { scope: string; embedder: Embedder | null }>();

function keyOf(cwd: string): string {
  let r = resolve(cwd);
  try { r = realpathSync.native(r); } catch { /* not created yet */ }
  return process.platform === "win32" ? r.toLowerCase() : r;
}

export function getWorkspace(cwd: string): Workspace {
  const key = keyOf(cwd);
  let ws = registry.get(key);
  if (ws?.closing) throw new Error("The workspace index is closing. Try again once it has closed.");
  if (!ws) {
    const bad = guardWorkspace(cwd);
    if (bad) throw new Error(bad);
    const real = realWorkspace(cwd);
    ws = { cwd: real, store: new RagStore(real), lastCheck: 0 };
    registry.set(key, ws);
  }
  return ws;
}

/** Abort running work and close the database(s). Pass a cwd to close just that workspace. */
export async function closeWorkspaces(cwd?: string): Promise<void> {
  const key = cwd === undefined ? undefined : keyOf(cwd);
  const drains: Promise<void>[] = [];
  for (const [k, ws] of registry) {
    if (key !== undefined && k !== key) continue;
    let drain = closing.get(ws);
    if (!drain) {
      ws.closing = true;
      drain = Promise.resolve().then(async () => {
        ws.ctl?.abort();
        try { await ws.running; } catch { /* ignore */ }
        try { ws.store.close(); } finally { if (registry.get(k) === ws) registry.delete(k); }
      });
      closing.set(ws, drain);
    }
    drains.push(drain);
  }
  await Promise.all(drains);
}

/** Start (or join) the indexing run for a workspace. */
export function startIndex(ws: Workspace, embedder: Embedder | null, o: Omit<IndexOptions, "signal"> & { signal?: AbortSignal } = {}): Promise<IndexResult> {
  const refused = (reason: string, cancelled = false) => Promise.resolve({
    filesTotal: 0, filesChanged: 0, filesRemoved: 0, chunks: 0, embedded: 0, pending: 0, cancelled, refused: reason, ms: 0,
  });
  if (ws.closing) return refused("workspace index is closing", true);
  if (o.signal?.aborted) return refused("index request was cancelled", true);
  const scope = JSON.stringify([
    [...new Set(o.roots ?? [])].sort(), !!o.full, !!o.allowLarge, o.maxFiles ?? 50_000, o.concurrency ?? 3,
  ]);
  if (ws.running) {
    const active = requests.get(ws);
    if (active?.scope === scope && active.embedder === embedder) return ws.running;
    return refused("A different index request is running. Retry this request after it finishes.");
  }
  requests.set(ws, { scope, embedder });
  const ctl = new AbortController();
  ws.ctl = ctl;
  ws.indexingScoped = !!o.roots?.length;
  ws.progress = undefined;
  const abort = () => ctl.abort(o.signal?.reason);
  if (o.signal?.aborted) abort();
  else o.signal?.addEventListener("abort", abort, { once: true });
  const p = runIndex(ws.cwd, ws.store, embedder, { ...o, signal: ctl.signal, onProgress: (pr) => { ws.progress = pr; o.onProgress?.(pr); } })
    .catch((e): IndexResult => {
      let stats;
      try { stats = ws.store.stats(); } catch { /* storage may be unavailable */ }
      return {
        filesTotal: stats?.files ?? 0, filesChanged: 0, filesRemoved: 0, chunks: stats?.chunks ?? 0,
        embedded: 0, pending: stats ? stats.chunks - stats.embedded : 0, cancelled: ctl.signal.aborted, ms: 0,
        indexError: `index failed: ${redactSecrets(e instanceof Error ? e.message : String(e))}`,
      };
    })
    .then((r) => {
      ws.last = r;
      ws.lastError = r.indexError ?? r.refused;
      if (!r.cancelled && !r.refused && !r.indexError && !o.roots?.length) ws.lastCheck = Date.now();
      return r;
    })
    .finally(() => {
      o.signal?.removeEventListener("abort", abort);
      ws.running = undefined;
      ws.ctl = undefined;
      ws.indexingScoped = undefined;
      requests.delete(ws);
    });
  ws.running = p;
  return p;
}

/** Real path of a workspace (symlinks resolved); the identity used to key indexes. */
export function realWorkspace(cwd: string): string {
  const r = resolve(cwd);
  try { return realpathSync.native(r); } catch { return r; }
}

/**
 * Refuse directories that are almost certainly not a project: filesystem roots, the user profile and its
 * well-known top-level folders (Documents, Desktop, Downloads, ...), and OS directories. Returns a message or undefined.
 */
export function guardWorkspace(cwd: string): string | undefined {
  const real = realWorkspace(cwd);
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p).replace(/[\\/]+$/, "");
  const me = norm(real);
  const home = realWorkspace(homedir());
  const bad = new Set<string>([norm(home), norm(dirname(home)), norm(parse(real).root)]);
  for (const d of ["Documents", "Desktop", "Downloads", "Pictures", "Music", "Videos", "OneDrive", "AppData"]) bad.add(norm(realWorkspace(join(home, d))));
  for (const d of ["/", "/home", "/usr", "/etc", "/var", "/opt", "/tmp", "/Users", "/Applications", "/System"]) bad.add(norm(realWorkspace(d)));
  for (const e of [process.env.windir, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData]) if (e) bad.add(norm(realWorkspace(e)));
  if (bad.has(me) || me === "") {
    return `refusing to index "${real}": it is a system/home-level directory, not a project. Open the project folder (or a sub-folder) as the working directory.`;
  }
  try { if (statSync(real).isDirectory()) return undefined; } catch { /* missing or inaccessible */ }
  return `refusing to index "${real}": workspace directory is missing or inaccessible.`;
}
