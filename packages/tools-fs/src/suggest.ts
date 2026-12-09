/**
 * `@` suggestions: fuzzy file/dir search over a cached per-workspace index (respects .gitignore + default ignores),
 * recent-file boost, enabled agents. Pure scoring is synchronous and fast (single pass over the cached array).
 */
import { walkFiles } from "./search.js";

export const INDEX_MAX_FILES = 50_000;
const STALE_MS = 5_000;

interface Entry { path: string; lower: string; base: string; depth: number; dir: boolean }
interface Index { entries: Entry[]; builtAt: number; building?: Promise<void>; capped: boolean; version: number }

const indexes = new Map<string, Index>();
const recents = new Map<string, string[]>(); // cwd -> most recent first (workspace-relative, forward slashes)

const keyOf = (cwd: string) => cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Remember a file the user opened/mentioned/edited this session (boosts it in suggestions). */
export function noteRecentFile(cwd: string, rel: string): void {
  const k = keyOf(cwd);
  const r = (recents.get(k) ?? []).filter((x) => x !== rel);
  r.unshift(rel.replace(/\\/g, "/"));
  recents.set(k, r.slice(0, 50));
}

/** Drop the cached index of a workspace (file watcher / after tools wrote files). The next query rebuilds. */
export function invalidateFileIndex(cwd?: string): void {
  if (!cwd) { indexes.clear(); return; }
  const ix = indexes.get(keyOf(cwd));
  if (ix) ix.builtAt = 0;
}

async function build(cwd: string, k: string): Promise<void> {
  const files: string[] = [];
  let capped = false;
  for await (const [, rel] of walkFiles({ root: cwd, useIgnores: true, maxFiles: INDEX_MAX_FILES + 1 })) {
    if (files.length >= INDEX_MAX_FILES) { capped = true; break; }
    files.push(rel);
  }
  const dirs = new Set<string>();
  for (const f of files) {
    let i = f.indexOf("/");
    while (i > 0) { dirs.add(f.slice(0, i)); i = f.indexOf("/", i + 1); }
  }
  const mk = (path: string, dir: boolean): Entry => {
    const p = dir ? path + "/" : path;
    const trimmed = dir ? path : p;
    return { path: p, lower: p.toLowerCase(), base: trimmed.slice(trimmed.lastIndexOf("/") + 1).toLowerCase(), depth: (p.match(/\//g)?.length ?? 0) - (dir ? 1 : 0), dir };
  };
  const entries = [...[...dirs].map((d) => mk(d, true)), ...files.map((f) => mk(f, false))];
  const prev = indexes.get(k);
  indexes.set(k, { entries, builtAt: Date.now(), capped, version: (prev?.version ?? 0) + 1 });
}

/** Warm (or refresh when stale: stale-while-revalidate, callers keep using the old list while it rebuilds). */
export async function ensureFileIndex(cwd: string): Promise<Index> {
  const k = keyOf(cwd);
  let ix = indexes.get(k);
  if (!ix) {
    const p = build(cwd, k).catch(() => { indexes.set(k, { entries: [], builtAt: Date.now(), capped: false, version: 0 }); });
    await p;
    return indexes.get(k)!;
  }
  if (Date.now() - ix.builtAt > STALE_MS && !ix.building) {
    ix.building = build(cwd, k).catch(() => {}).finally(() => { const cur = indexes.get(k); if (cur) cur.building = undefined; });
    if (ix.builtAt === 0) { await ix.building; ix = indexes.get(k)!; } // explicitly invalidated: wait for fresh data
  }
  return ix;
}

/** Score one candidate against a lowercase query; 0 = no match. Exported for tests. */
export function scorePath(q: string, e: Pick<Entry, "lower" | "base" | "depth" | "dir">, recentRank = -1): number {
  let s: number;
  if (!q) s = 10;
  else {
    const { base, lower } = e;
    if (base === q || base === q + "/") s = 200;
    else if (base.startsWith(q)) s = 150 - Math.min(40, base.length - q.length);
    else if (base.includes(q)) s = 110;
    else {
      const pi = lower.indexOf(q);
      if (pi >= 0) s = lower[pi - 1] === "/" ? 100 : 70; // path substring, boosted on a segment start
      else {
        // fuzzy subsequence over the path with bonuses for consecutive runs / segment starts
        let qi = 0, run = 0, bonus = 0;
        for (let i = 0; i < lower.length && qi < q.length; i++) {
          if (lower[i] === q[qi]) {
            qi++; run++;
            bonus += run > 1 ? 3 : 1;
            if (i === 0 || lower[i - 1] === "/" || lower[i - 1] === "-" || lower[i - 1] === "_" || lower[i - 1] === ".") bonus += 4;
          } else run = 0;
        }
        if (qi < q.length) return 0;
        s = 20 + Math.min(40, bonus);
      }
    }
  }
  s -= Math.min(30, e.depth * 3); // shallow first
  s -= Math.min(10, e.lower.length / 20); // shorter paths first
  if (e.dir) s += 2;
  if (recentRank >= 0) s += 40 - Math.min(30, recentRank * 3);
  return Math.max(1, s);
}

export interface MentionItem {
  kind: "file" | "dir" | "agent" | "mcp";
  label: string;
  insertText: string;
  detail?: string;
  score: number;
}

export interface SuggestMentionsOptions {
  cwd: string;
  query: string;
  limit?: number;
  /** Enabled agents (listed as `@agent-name`). */
  agents?: { name: string; description?: string }[];
  /** MCP resources, when the host can list them (`@server:uri`). */
  mcpResources?: { server: string; uri: string; name?: string }[];
}

const quoteIfNeeded = (p: string) => (/[\s"'`<>|*?]/.test(p) ? `@"${p.replace(/"/g, "")}"` : `@${p}`);

export async function suggestMentions(o: SuggestMentionsOptions): Promise<{ items: MentionItem[]; capped?: boolean }> {
  const limit = Math.max(1, Math.min(o.limit ?? 20, 100));
  let q = o.query.trim().replace(/^@/, "").replace(/^["']/, "").replace(/\\/g, "/").toLowerCase();
  if (q.startsWith("./")) q = q.slice(2);
  const items: MentionItem[] = [];
  const ix = await ensureFileIndex(o.cwd);
  const rec = recents.get(keyOf(o.cwd)) ?? [];
  const recRank = new Map(rec.map((r, i) => [r.toLowerCase(), i]));
  // keep the top `limit` with a small insertion list (avoid sorting 50k items)
  const top: MentionItem[] = [];
  let floor = 0;
  for (const e of ix.entries) {
    if (top.length >= limit && q === "") { /* empty query still scores everything for recents/shallow */ }
    const s = scorePath(q, e, recRank.get(e.lower) ?? -1);
    if (s <= 0 || (top.length >= limit && s <= floor)) continue;
    const label = e.path;
    const slash = label.replace(/\/$/, "").lastIndexOf("/");
    top.push({ kind: e.dir ? "dir" : "file", label, insertText: quoteIfNeeded(label), ...(slash > 0 ? { detail: label.slice(0, slash + 1) } : {}), score: Math.round(s) });
    if (top.length > limit * 2) { top.sort((a, b) => b.score - a.score); top.length = limit; floor = top[limit - 1].score; }
  }
  items.push(...top);
  for (const a of o.agents ?? []) {
    const n = `agent-${a.name}`;
    const s = q ? scorePath(q, { lower: n.toLowerCase(), base: n.toLowerCase(), depth: 0, dir: false }) : 5;
    if (s > 0) items.push({ kind: "agent", label: n, insertText: `@${n}`, ...(a.description ? { detail: a.description.slice(0, 120) } : {}), score: Math.round(s) + 20 });
  }
  for (const r of o.mcpResources ?? []) {
    const label = `${r.server}:${r.uri}`;
    const s = q ? scorePath(q, { lower: label.toLowerCase(), base: label.toLowerCase(), depth: 0, dir: false }) : 3;
    if (s > 0) items.push({ kind: "mcp", label, insertText: `@${label}`, ...(r.name ? { detail: r.name } : {}), score: Math.round(s) });
  }
  items.sort((a, b) => b.score - a.score || a.label.length - b.label.length || (a.label < b.label ? -1 : 1));
  return { items: items.slice(0, limit), ...(ix.capped ? { capped: true } : {}) };
}
