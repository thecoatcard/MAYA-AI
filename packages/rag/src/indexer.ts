import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { redactSecrets } from "@coatcard/core";
import { chunkCoverage } from "./chunk.js";
import { EmbedUnavailableError, LEGACY_INDEX_NOTICE, prepareEmbedder, spaceId, validVector, type Embedder } from "./embed.js";
import { IGNORED_DIRS, IgnoreStack, MAX_DATA_BYTES, MAX_FILE_BYTES, builtinIgnoredFile, isDataLanguage, languageOf } from "./ignore.js";
import { RagStore, type NewChunk } from "./store.js";

export interface Progress {
  phase: "scan" | "embed" | "done";
  filesDone: number;
  filesTotal: number;
  chunks: number;
  /** Total stored coverage, including unchanged vectors. */
  embedded: number;
  /** Vectors written by this run only. */
  embeddedThisRun?: number;
}

export interface IndexOptions {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  /** Re-chunk and re-embed everything. */
  full?: boolean;
  /** Restrict the walk to these relative files or directories; default whole workspace. */
  roots?: string[];
  /** Parallel embedding batches (default 3). */
  concurrency?: number;
  /** Refuse workspaces with more indexable files than this (default 50000) unless allowLarge. */
  maxFiles?: number;
  allowLarge?: boolean;
}

export interface IndexResult {
  filesTotal: number;
  filesChanged: number;
  filesRemoved: number;
  chunks: number;
  embedded: number;
  pending: number;
  partialFiles?: number;
  unmeasuredFiles?: number;
  /** Set when embedding stopped early (search degrades to keyword-only for the pending chunks). */
  embedError?: string;
  /** App-authored, user-facing diagnostic. */
  embedNotice?: string;
  /** Set by startIndex when the scan or index storage operation fails. */
  indexError?: string;
  cancelled: boolean;
  /** Set when indexing was refused (too many files, unsafe directory); nothing was changed. */
  refused?: string;
  ms: number;
}

interface Cand { rel: string; abs: string; mtimeMs: number; size: number; lang: string }

const sha = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");
const scopeKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const within = (path: string, root: string) => scopeKey(path) === scopeKey(root) || scopeKey(path).startsWith(scopeKey(root) + "/");
const scopePaths = (roots?: string[]) => roots?.filter(Boolean).map((root) => {
  const path = root.replace(/\\/g, "/");
  if (/^(\/|[a-z]:)/i.test(path) || path.split("/").includes("..")) throw new Error("index roots must be relative workspace paths");
  return path.split("/").filter((part) => part && part !== ".").join("/");
}).filter(Boolean) ?? [];

/**
 * Walk the workspace. Symlinks, junctions and anything that is not a regular file/dir are never followed
 * (so nothing outside the workspace can be reached through a link).
 */
export async function* walk(cwd: string, signal?: AbortSignal, roots?: string[]): AsyncGenerator<Cand> {
  const scope = scopePaths(roots);
  async function* dir(rel: string, stack: IgnoreStack): AsyncGenerator<Cand> {
    if (signal?.aborted) return;
    const abs = rel ? join(cwd, rel) : cwd;
    let ents;
    try { ents = await readdir(abs, { withFileTypes: true }); } catch (error) {
      if (rel && missing(error)) return;
      throw error;
    }
    if (ents.some((e) => e.name === ".gitignore" && e.isFile())) {
      try { stack = stack.push(rel, await readFile(join(abs, ".gitignore"), "utf8")); } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of ents) {
      if (signal?.aborted) return;
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const inScope = !scope.length || scope.some((root) => within(r, root));
      if (e.isDirectory()) {
        if (!inScope && !scope.some((root) => within(root, r))) continue;
        if (IGNORED_DIRS.has(e.name.toLowerCase()) || stack.ignored(r, true)) continue;
        yield* dir(r, stack);
      } else if (e.isFile()) {
        if (!inScope || builtinIgnoredFile(r) || stack.ignored(r, false)) continue;
        const lang = languageOf(r);
        if (!lang) continue;
        let st;
        try { st = await lstat(join(cwd, r)); } catch (error) {
          if (missing(error)) continue;
          throw error;
        }
        if (!st.isFile() || st.size === 0 || st.size > (isDataLanguage(lang) ? MAX_DATA_BYTES : MAX_FILE_BYTES)) continue;
        yield { rel: r, abs: join(cwd, r), mtimeMs: st.mtimeMs, size: st.size, lang };
      }
    }
  }
  yield* dir("", new IgnoreStack());
}

/** Decode as strict UTF-8; null for binary / non-UTF8. */
export function decodeText(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, ""); } catch { return null; }
}

const indexRuns = new Map<string, Promise<IndexResult>>();

export async function runIndex(cwd: string, store: RagStore, embedder: Embedder | null, o: IndexOptions = {}): Promise<IndexResult> {
  const path = realpathSync.native(store.path);
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const previous = indexRuns.get(key);
  const run = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(() => indexWithMigration(cwd, store, embedder, o))
    .finally(() => { if (indexRuns.get(key) === run) indexRuns.delete(key); });
  indexRuns.set(key, run);
  return run;
}

async function indexWithMigration(cwd: string, store: RagStore, embedder: Embedder | null, o: IndexOptions): Promise<IndexResult> {
  scopePaths(o.roots); // Reject invalid scopes even when a legacy store is deliberately left alone.
  const previous = store.getMeta("space");
  const initial = store.stats();
  if (o.signal?.aborted) return { filesTotal: initial.files, filesChanged: 0, filesRemoved: 0, chunks: initial.chunks, embedded: 0, pending: initial.chunks - initial.embedded, cancelled: true, ms: 0 };
  if (!embedder) {
    const preserveUnchangedVectors = Boolean(previous || initial.embedded);
    const lexical = await indexWorkspace(cwd, store, null, o, preserveUnchangedVectors);
    if (!preserveUnchangedVectors || lexical.cancelled || lexical.refused) return lexical;
    const notice = "Semantic indexing is disabled. Keyword search was refreshed; vectors for unchanged files were preserved.";
    return { ...lexical, embedError: notice, embedNotice: notice };
  }
  if (!previous && !initial.embedded && (!o.full || o.roots?.length || !initial.files || !embedder)) return indexWorkspace(cwd, store, embedder, o);
  const t0 = Date.now();
  const unchanged = (message: string, notice = message): IndexResult => ({
    filesTotal: initial.files, filesChanged: 0, filesRemoved: 0, chunks: initial.chunks, embedded: 0,
    pending: initial.chunks - initial.embedded, partialFiles: initial.partialFiles, unmeasuredFiles: initial.unmeasuredFiles, embedError: message, embedNotice: notice || undefined, cancelled: !!o.signal?.aborted, ms: Date.now() - t0,
  });
  let backend: Embedder;
  try {
    backend = await prepareEmbedder(embedder, initial.model ?? undefined);
    if ((!previous || initial.model !== spaceId(backend)) && (!o.full || o.roots?.length)) return unchanged(LEGACY_INDEX_NOTICE);
    if (!backend.dim) {
      const [probe] = await backend.embed(["embedding dimension check"], "query", o.signal);
      if (!validVector(probe, backend.dim)) throw new EmbedUnavailableError("AI Magic Backend embedding dimension could not be verified.");
    }
    o.signal?.throwIfAborted();
  } catch (error) {
    return unchanged(redactSecrets(error instanceof Error ? error.message : String(error)), error instanceof EmbedUnavailableError ? error.message : "");
  }
  const target = spaceId(backend) + "|" + backend.dim;
  if (!o.full && previous === target) return indexWorkspace(cwd, store, backend, o);
  if (!o.full || o.roots?.length) return unchanged(previous !== target ? LEGACY_INDEX_NOTICE : "Full reindex requires the whole workspace. The existing index was preserved.");

  // Build away from the live database. The legacy store stays usable for lexical search until every new vector is ready.
  const version = store.version();
  const staged = new RagStore(cwd, "index-migration-" + randomUUID() + ".sqlite");
  try {
    const next = await indexWorkspace(cwd, staged, backend, o);
    if (next.cancelled || next.refused || next.embedError || next.indexError || next.pending || staged.getMeta("space") !== target) {
      if (next.refused) return { ...unchanged(next.refused), embedError: undefined, embedNotice: undefined, refused: next.refused };
      return unchanged(next.embedError ?? next.indexError ?? next.refused ?? "Replacement index was not fully built.", next.embedNotice ?? "Replacement was not fully built; the existing index was preserved.");
    }
    o.signal?.throwIfAborted();
    staged.close();
    store.replaceFrom(staged.path, version, previous);
    return next;
  } catch (error) {
    return unchanged(redactSecrets(error instanceof Error ? error.message : String(error)), error instanceof EmbedUnavailableError ? error.message : "");
  } finally {
    staged.close();
    // Only remove known, uniquely named files created by this attempt, not prior indexes or directories.
    for (const file of [staged.path, staged.path + "-wal", staged.path + "-shm", staged.path + "-journal"]) {
      try { const item = await lstat(file); if (item.isFile() && item.nlink === 1) await unlink(file); } catch { /* unused staging file */ }
    }
  }
}

async function indexWorkspace(cwd: string, store: RagStore, embedder: Embedder | null, o: IndexOptions, preserveUnchangedVectors = false): Promise<IndexResult> {
  const t0 = Date.now();
  const { signal } = o;
  const prog = (phase: Progress["phase"], filesDone: number, filesTotal: number, embeddedThisRun: number) => {
    if (!o.onProgress) return;
    const stored = store.stats();
    o.onProgress({ phase, filesDone, filesTotal, chunks: stored.chunks, embedded: stored.embedded, embeddedThisRun });
  };

  const scope = scopePaths(o.roots);
  const known = store.files();
  const seen = new Set<string>();
  const cands: Cand[] = [];
  const maxFiles = o.maxFiles ?? 50_000;
  let tooMany = false;
  for await (const c of walk(cwd, signal, o.roots)) {
    cands.push(c);
    if (cands.length > maxFiles && !o.allowLarge) { tooMany = true; break; }
  }
  if (tooMany) {
    const st0 = store.stats();
    return { filesTotal: st0.files, filesChanged: 0, filesRemoved: 0, chunks: st0.chunks, embedded: 0, pending: st0.chunks - st0.embedded, cancelled: false, ms: Date.now() - t0,
      refused: `workspace has more than ${maxFiles} indexable files; this looks like a directory that is too broad. Open a narrower project folder or select narrower roots. A full rebuild does not increase this limit.` };
  }
  let changed = 0, done = 0;
  if (!signal?.aborted) {
    for (const c of cands) {
      if (signal?.aborted) break;
      seen.add(c.rel);
      const prev = known.get(c.rel);
      let buf: Buffer;
      try {
        buf = await readFile(c.abs, { signal });
      } catch (error) {
        if (signal?.aborted) break;
        if (!missing(error)) throw error;
        seen.delete(c.rel);
        done++;
        continue;
      }
      if (signal?.aborted) break;
      const hash = sha(buf);
      const row = { path: c.rel, mtimeMs: c.mtimeMs, size: buf.length, hash, lang: c.lang };
      if ((!o.full || preserveUnchangedVectors) && prev?.hash === hash && prev.lang === c.lang) {
        if (prev.mtimeMs !== row.mtimeMs || prev.size !== row.size) store.touchFile({ ...row, truncated: prev.truncated });
      } else {
        const text = buf.length && buf.length <= (isDataLanguage(c.lang) ? MAX_DATA_BYTES : MAX_FILE_BYTES) ? decodeText(buf) : null;
        if (text === null) seen.delete(c.rel);
        else {
          const coverage = chunkCoverage(redactSecrets(text));
          const chunks: NewChunk[] = coverage.chunks.map((k) => ({ ...k, hash: sha(k.text) }));
          store.replaceFile({ ...row, truncated: coverage.truncated }, chunks, !!embedder && !o.full && !!prev);
          changed++;
        }
      }
      done++;
      if (done % 25 === 0) { prog("scan", done, cands.length, 0); await new Promise((r) => setImmediate(r)); }
    }
  }

  let removed = 0;
  if (!signal?.aborted) {
    for (const p of known.keys()) if (!seen.has(p) && (!scope.length || scope.some((root) => within(p, root)))) {
      store.deleteFile(p);
      removed++;
    }
  }
  prog("scan", done, cands.length, 0);

  // ---- embedding phase: chunks with no vector yet ----
  let embedError: string | undefined;
  let embedNotice: string | undefined;
  let active: Embedder | undefined;
  if (embedder && !signal?.aborted && store.stats().chunks) {
    try {
      const backend = await prepareEmbedder(embedder, store.stats().model ?? undefined);
      signal?.throwIfAborted();
      if (!backend.dim) {
        const [probe] = await backend.embed(["dimension probe"], "query", signal);
        if (!validVector(probe, backend.dim)) throw new Error("embedding dimension probe returned an invalid vector");
      }
      active = backend;
    } catch (e) {
      if (!signal?.aborted) {
        embedError = redactSecrets(e instanceof Error ? e.message : String(e));
        if (e instanceof EmbedUnavailableError) embedNotice = e.message;
      }
    }
  }
  let embedded = 0;
  if (active && !signal?.aborted) {
    const embedder = active;
    const dim = embedder.dim;
    const space = `${spaceId(embedder)}|${dim}`;
    store.useEmbedSpace(spaceId(embedder), dim);
    const batch = Math.max(1, Math.min(Math.trunc(embedder.maxBatch || 64), 100));
    const conc = Math.max(1, Math.min(Math.trunc(o.concurrency || embedder.concurrency || 3), 6));
    let stop = false;
    const claimed = new Set<number>();
    const worker = async () => {
      while (!stop && !signal?.aborted) {
        // claim a batch synchronously so parallel workers never take the same rows
        const rows = store.pending(batch + claimed.size).filter((r) => !claimed.has(r.id)).slice(0, batch);
        if (!rows.length) return;
        rows.forEach((r) => claimed.add(r.id));
        let vecs: Float32Array[];
        try {
          vecs = await embedder.embed(rows.map((r) => r.text), "doc", signal);
          if (signal?.aborted) return;
          if (vecs.length !== rows.length || rows.some((_, i) => !validVector(vecs[i], dim))) {
            throw new Error("embedding batch returned invalid vectors");
          }
        } catch (e) {
          if (signal?.aborted) return;
          stop = true;
          embedError = redactSecrets(e instanceof Error ? e.message : String(e));
          if (e instanceof EmbedUnavailableError) embedNotice = e.message;
          return;
        } finally {
          rows.forEach((r) => claimed.delete(r.id));
        }
        embedded += store.setEmbeddings(rows.map((r, i) => ({ ...r, vec: vecs[i]! })), space);
        prog("embed", done, cands.length, embedded);
      }
    };
    // a failed batch stays pending (emb NULL) and is retried by the next run
    const workers = await Promise.allSettled(Array.from({ length: conc }, async () => {
      try { await worker(); } catch (error) { stop = true; throw error; }
    }));
    for (const result of workers) if (result.status === "rejected") throw result.reason;
  }

  if (!signal?.aborted) store.setMeta("updated", String(Date.now()));
  const st = store.stats();
  prog("done", done, cands.length, embedded);
  return {
    filesTotal: st.files, filesChanged: changed, filesRemoved: removed, chunks: st.chunks, embedded,
    pending: st.chunks - st.embedded, partialFiles: st.partialFiles, unmeasuredFiles: st.unmeasuredFiles, embedError, embedNotice, cancelled: !!signal?.aborted, ms: Date.now() - t0,
  };
}

export { EmbedUnavailableError };
