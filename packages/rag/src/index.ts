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
export { aimagicEmbedder, geminiEmbedder, localEmbedder, autoEmbedder, probeLocal, embedderFromEnv, spaceId, normalize, classifyEmbedError, EmbedUnavailableError, LOCAL_INSTALL_HINT, type Embedder, type EmbedKind, type AiMagicEmbedderOptions, type GeminiEmbedderOptions, type LocalEmbedderOptions } from "./embed.js";
export { loadSession, saveSession, pruneSessions, type SessionState } from "./session.js";
export { RagStore, type Stats } from "./store.js";
export { getWorkspace, startIndex, closeWorkspaces, guardWorkspace, realWorkspace, type Workspace } from "./workspace.js";
export { globToRegex, parseGitignore, IgnoreStack, languageOf } from "./ignore.js";

export interface AutoIndexOptions {
  /** Default: Gemini from env; null/absent key => keyword-only. */
  embedder?: Embedder | null;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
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

/** Start incremental background indexing of `cwd` (e.g. when a workspace opens). Safe to call repeatedly: joins a running pass. */
export function autoIndex(cwd: string, o: AutoIndexOptions = {}): AutoIndexHandle {
  const unavailable = (msg: string, failed = false): AutoIndexHandle => {
    const empty: IndexResult = { filesTotal: 0, filesChanged: 0, filesRemoved: 0, chunks: 0, embedded: 0, pending: 0, cancelled: false, ms: 0, ...(failed ? { indexError: msg } : { refused: msg }) };
    return { status: () => ({ running: false, stats: { files: 0, chunks: 0, embedded: 0, model: null, dim: null, updatedAt: null }, last: empty, error: msg }), done: Promise.resolve(empty), stop() {} };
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
  const extra: Omit<IndexOptions, "signal"> = { onProgress: o.onProgress, roots: o.roots };
  const done = startIndex(ws, embedder, { ...extra, signal: o.signal });
  const ctl = ws.ctl;
  return {
    status: () => ({ running: !!ws.running, progress: ws.progress, stats: ws.store.stats(), last: ws.last, error: ws.lastError }),
    done,
    stop: () => ctl?.abort(),
  };
}
