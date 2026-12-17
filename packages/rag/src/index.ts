import type { Embedder } from "./embed.js";
import { redactSecrets } from "@coatcard/core";
import { embedderFromEnv } from "./embed.js";
import type { IndexOptions, IndexResult, Progress } from "./indexer.js";
import { getWorkspace, guardWorkspace, startIndex } from "./workspace.js";
import type { Stats } from "./store.js";

export { ragTools, defang, MAX_OUTPUT, type RagToolsOptions } from "./tools.js";
export { hybridSearch, type SearchHit, type SearchOptions, type SearchResult } from "./search.js";
export { runIndex, walk, decodeText, type IndexOptions, type IndexResult, type Progress } from "./indexer.js";
export { chunkText, ftsQuery, splitIdent, type Chunk, type ChunkOptions } from "./chunk.js";
export { aimagicEmbedder, embedderFromEnv, spaceId, normalize, EmbedUnavailableError, type Embedder, type EmbedKind, type AiMagicEmbedderOptions } from "./embed.js";
export { loadSession, saveSession, pruneSessions, type SessionState } from "./session.js";
export { RagStore, type Stats } from "./store.js";
export { getWorkspace, startIndex, closeWorkspaces, guardWorkspace, realWorkspace, type Workspace } from "./workspace.js";
export { globToRegex, parseGitignore, IgnoreStack, languageOf } from "./ignore.js";

export interface AutoIndexOptions {
  /** Default: AI Magic Backend from env; null => keyword-only. */
  embedder?: Embedder | null;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  /** Explicitly rebuild the full semantic index instead of refreshing it incrementally. */
  full?: boolean;
  /** Limit to these top-level paths. */
  roots?: string[];
}

export interface AutoIndexHandle {
  status(): { running: boolean; progress?: Progress; stats: Stats; last?: IndexResult; error?: string };
  /** Resolves when the current run finishes (never rejects). */
  done: Promise<IndexResult>;
  /** Abort the run; the partial index stays valid and the next run continues from it. */
  stop(): void;
}

/** Start background indexing of `cwd`. Compatible calls can observe one pass; only its owner can stop it. */
export function autoIndex(cwd: string, o: AutoIndexOptions = {}): AutoIndexHandle {
  const emptyStats: Stats = { files: 0, chunks: 0, embedded: 0, model: null, dim: null, updatedAt: null, partialFiles: 0, unmeasuredFiles: 0 };
  const unavailable = (msg: string, failed = false): AutoIndexHandle => {
    const empty: IndexResult = { filesTotal: 0, filesChanged: 0, filesRemoved: 0, chunks: 0, embedded: 0, pending: 0, cancelled: false, ms: 0, ...(failed ? { indexError: msg } : { refused: msg }) };
    return { status: () => ({ running: false, stats: emptyStats, last: empty, error: msg }), done: Promise.resolve(empty), stop() {} };
  };
  if (/^(off|0|false|no)$/i.test(process.env.COATCARD_RAG ?? "on")) return unavailable("disabled (COATCARD_RAG=off)");
  const bad = guardWorkspace(cwd);
  if (bad) return unavailable(bad);
  let ws;
  try { ws = getWorkspace(cwd); }
  catch (error) {
    return unavailable(`index failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`, true);
  }
  const embedder = o.embedder === undefined ? embedderFromEnv() : o.embedder;
  const extra: Omit<IndexOptions, "signal"> = { onProgress: o.onProgress, roots: o.roots, full: o.full };
  const previous = ws.running;
  const done = startIndex(ws, embedder, { ...extra, signal: o.signal });
  const ctl = !previous && ws.running === done ? ws.ctl : undefined;
  let result: IndexResult | undefined;
  void done.then(value => { result = value; });
  return {
    status: () => {
      const running = !ws.closing && ws.running === done;
      return {
        running,
        progress: running ? ws.progress : undefined,
        stats: ws.closing ? emptyStats : ws.store.stats(),
        last: result,
        error: result?.indexError ?? result?.refused,
      };
    },
    done,
    stop: () => ctl?.abort(),
  };
}
