import { ftsQuery } from "./chunk.js";
import { EmbedUnavailableError, LEGACY_INDEX_NOTICE, prepareEmbedder, spaceId, validVector, type Embedder } from "./embed.js";
import { globToRegex } from "./ignore.js";
import type { RagStore } from "./store.js";

export interface SearchHit { path: string; startLine: number; endLine: number; score: number; snippet: string; lang: string; via: "keyword" | "vector" | "both"; seen?: boolean }
export interface SearchOptions {
  query: string;
  k?: number;
  pathGlob?: string;
  language?: string;
  signal?: AbortSignal;
  /** Session novelty: true when this range was already returned earlier in the session; such hits are demoted (x0.6) and flagged. */
  seen?: (path: string, startLine: number, endLine: number) => boolean;
}
export interface SearchResult { hits: SearchHit[]; mode: "hybrid" | "keyword"; note?: string }

const RRF_K = 60;
const CAND = 60;
const SNIPPET = 700;

export async function hybridSearch(store: RagStore, embedder: Embedder | null, o: SearchOptions): Promise<SearchResult> {
  o.signal?.throwIfAborted();
  let q: Float32Array | undefined;
  let querySpace: string | undefined;
  let note: string | undefined;
  const st = store.stats();
  if (embedder && st.embedded > 0) {
    try {
      const backend = await prepareEmbedder(embedder, st.model ?? undefined);
      o.signal?.throwIfAborted();
      if (st.model !== spaceId(backend)) throw new EmbedUnavailableError(LEGACY_INDEX_NOTICE);
      const [vector] = await backend.embed([o.query], "query", o.signal);
      if (!validVector(vector, st.dim ?? 0)) throw new EmbedUnavailableError(LEGACY_INDEX_NOTICE);
      q = vector;
      querySpace = `${st.model}|${st.dim}`;
    } catch (error) {
      o.signal?.throwIfAborted();
      note = error instanceof EmbedUnavailableError ? error.message + " (keyword-only)" : "semantic search unavailable; keyword-only";
    }
  } else if (!embedder) note = "semantic search disabled; keyword-only";
  else note = "no embeddings yet; keyword-only";
  o.signal?.throwIfAborted();
  return store.readSnapshot(() => rankHits(store, o, q, querySpace, note));
}

function rankHits(store: RagStore, o: SearchOptions, q: Float32Array | undefined, querySpace: string | undefined, note: string | undefined): SearchResult {
  const k = Math.max(1, Math.min(o.k ?? 8, 30));
  const lang = o.language?.trim().toLowerCase() || undefined;
  const globRe = o.pathGlob?.trim() ? globToRegex(o.pathGlob.trim()) : undefined;
  const accept = (p: string, l: string) => (!globRe || globRe.test(p)) && (!lang || l === lang);

  const novel = o.seen ? (path: string, start: number, end: number) => !o.seen!(path, start, end) : undefined;
  const m = ftsQuery(o.query);
  const keyword = m ? store.keyword(m, CAND, lang, globRe && ((path) => globRe.test(path)), novel) : [];
  let vectors: { id: number; score: number }[] = [];
  if (q && querySpace === store.getMeta("space")) {
    vectors = store.vector(q, CAND, accept, novel);
    if (!vectors.length) note = "no eligible semantic candidates; keyword-only";
    else {
      const st = store.stats();
      if (st.embedded < st.chunks) note = `semantic coverage partial (${st.embedded}/${st.chunks} chunks embedded)`;
    }
  } else if (q) note = "index embedding space changed during search; keyword-only";

  const rows = store.getChunks([...new Set([...keyword, ...vectors].map(x => x.id))]);
  const seenIds = new Set<number>();
  if (o.seen) for (const c of rows.values()) if (o.seen(c.path, c.startLine, c.endLine)) seenIds.add(c.id);
  const rank = (items: { id: number }[]) => {
    let unseenRank = 0;
    return new Map(items.map((item, i) => [item.id, seenIds.has(item.id) ? i : unseenRank++]));
  };
  const kwRank = rank(keyword);
  const vecRank = rank(vectors);

  const fused = new Map<number, number>();
  const add = (ranks: Map<number, number>) => ranks.forEach((rank, id) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
  add(kwRank); add(vecRank);
  const ordered = [...fused.entries()].map(([id, s]) => ({ id, s }));
  for (const x of ordered) if (seenIds.has(x.id)) x.s *= 0.6;
  ordered.sort((a, b) => b.s - a.s);

  const hits: SearchHit[] = [];
  const accepted: { path: string; startLine: number; endLine: number; text: string }[] = [];
  for (const { id, s } of ordered) {
    const c = rows.get(id);
    if (!c) continue;
    // dedupe overlapping chunks from the same file (overlap lines or adjacent duplicates)
    if (accepted.some((h) => {
      if (h.path !== c.path || c.startLine > h.endLine || c.endLine < h.startLine) return false;
      // Long single lines are split into disjoint pieces with identical line numbers.
      return !(h.startLine === h.endLine && c.startLine === c.endLine && h.text !== c.text);
    })) continue;
    accepted.push(c);
    const inK = kwRank.has(id), inV = vecRank.has(id);
    hits.push({
      path: c.path, startLine: c.startLine, endLine: c.endLine, lang: c.lang, score: Number((s * (RRF_K + 1)).toFixed(4)),
      snippet: c.text.length > SNIPPET ? c.text.slice(0, SNIPPET) + " ..." : c.text,
      via: inK && inV ? "both" : inV ? "vector" : "keyword", ...(seenIds.has(id) ? { seen: true } : {}),
    });
    if (hits.length >= k) break;
  }
  const mode = hits.some(h => h.via !== "keyword") ? "hybrid" : "keyword";
  if (vectors.length && mode === "keyword") note = "no semantic candidates contributed to the returned results; keyword-only";
  return { hits, mode, note };
}
