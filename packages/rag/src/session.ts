import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storageDirectory } from "./store.js";

/**
 * Per-session retrieval state, stored at <cwd>/.coatcard/rag/sessions/<sessionId>.json.
 * The index itself is shared by every session of a workspace; only this small "what did I already see / is RAG on" state is per session.
 */
export interface SessionState {
  id: string;
  enabled: boolean;
  /** path -> line ranges already returned to the model in this session. */
  seen: Record<string, [number, number][]>;
  updatedAt: number;
}

export const MAX_SESSIONS = 20;
const MAX_AGE_MS = 30 * 24 * 3600_000;
const MAX_PATHS = 500;
const MAX_RANGES = 40;

const plainId = /^[A-Za-z0-9_-]{1,64}$/;
const deviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const safeSessionId = (id: string) =>
  plainId.test(id) && !deviceName.test(id) ? id : `.session-${createHash("sha256").update(id).digest("hex")}`;

const emptySeen = (): SessionState["seen"] => Object.create(null);

export function loadSession(cwd: string, rawId: string): SessionState {
  const id = safeSessionId(rawId);
  const seen = emptySeen();
  try {
    const file = join(storageDirectory(cwd, false, true), `${id}.json`);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) return { id, enabled: true, seen, updatedAt: 0 };
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (j && typeof j === "object" && (!j.id || j.id === id)) {
      if (j.seen && typeof j.seen === "object" && !Array.isArray(j.seen)) {
        for (const [path, ranges] of Object.entries(j.seen).slice(-MAX_PATHS)) {
          if (Array.isArray(ranges)) seen[path] = ranges.filter((range): range is [number, number] =>
            Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) && range[0] > 0 && range[1] >= range[0],
          ).slice(-MAX_RANGES);
        }
      }
      return { id, enabled: j.enabled !== false, seen, updatedAt: Number(j.updatedAt) || 0 };
    }
  } catch { /* new or corrupt: start fresh */ }
  return { id, enabled: true, seen, updatedAt: 0 };
}

export function saveSession(cwd: string, s: SessionState, maxSessions = MAX_SESSIONS) {
  if (!(plainId.test(s.id) && !deviceName.test(s.id)) && !/^\.session-[a-f0-9]{64}$/.test(s.id)) return false;
  let tmp: string | undefined;
  try {
    const dir = storageDirectory(cwd, true, true);
    s.updatedAt = Date.now();
    const paths = Object.keys(s.seen);
    if (paths.length > MAX_PATHS) for (const p of paths.slice(0, paths.length - MAX_PATHS)) delete s.seen[p];
    const f = join(dir, `${s.id}.json`);
    tmp = `${f}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { flag: "wx" });
    renameSync(tmp, f);
    pruneSessions(cwd, maxSessions, s.id);
    return true;
  } catch {
    if (tmp) try { unlinkSync(tmp); } catch { /* temporary file may not exist */ }
    return false;
  }
}

/** Keep the newest `max` sessions (never the current one) and drop anything older than 30 days. */
export function pruneSessions(cwd: string, max = MAX_SESSIONS, keepId?: string) {
  let files: { f: string; t: number; id: string }[] = [];
  try {
    const dir = storageDirectory(cwd, false, true);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const f = join(dir, entry.name);
      try { files.push({ f, id: entry.name.slice(0, -5), t: lstatSync(f).mtimeMs }); } catch { /* already removed */ }
    }
  } catch { return; }
  files.sort((a, b) => b.t - a.t);
  const now = Date.now();
  files.forEach((x, i) => {
    if (x.id === keepId) return;
    if (i >= max || now - x.t > MAX_AGE_MS) { try { unlinkSync(x.f); } catch { /* ignore */ } }
  });
}

export function markSeen(s: SessionState, hits: { path: string; startLine: number; endLine: number }[]) {
  for (const h of hits) {
    const r = Object.hasOwn(s.seen, h.path) ? s.seen[h.path]! : (s.seen[h.path] = []);
    r.push([h.startLine, h.endLine]);
    if (r.length > MAX_RANGES) r.splice(0, r.length - MAX_RANGES);
  }
}

export const wasSeen = (s: SessionState) => (path: string, a: number, b: number) =>
  (Object.hasOwn(s.seen, path) ? s.seen[path] ?? [] : []).some(([x, y]) => a >= x && b <= y);
