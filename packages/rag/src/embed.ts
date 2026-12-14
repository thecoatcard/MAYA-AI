import { gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";

export type EmbedKind = "doc" | "query";

export interface Embedder {
  /** Identifies the vector space; a change invalidates stored vectors. */
  readonly model: string;
  /** Vector length; 0 until the Backend returns its native dimension. */
  readonly dim: number;
  /** Vector-space identity, "provider:model" (defaults to `model`). A change re-embeds the index. */
  readonly id?: string;
  readonly provider?: string;
  /** Preferred parallel batches. */
  readonly concurrency?: number;
  /** Verify the selected embedding route (test seam). */
  prepare?(prefer?: string): Promise<void>;
  /** Select a backend for one operation without depending on the shared active backend later. */
  select?(prefer?: string): Promise<Embedder>;
  /** Returns one unit-length vector per input text. Throws when no embedding is possible right now. */
  embed(texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]>;
  /** Max texts per call (the indexer batches accordingly). */
  readonly maxBatch?: number;
}

export const spaceId = (e: Embedder) => e.id ?? e.model;

/** Pin a provider for the whole operation when a shared selector returns one. */
export async function prepareEmbedder(embedder: Embedder, prefer?: string): Promise<Embedder> {
  if (embedder.select) return embedder.select(prefer);
  await embedder.prepare?.(prefer);
  return embedder;
}

export function validVector(vector: Float32Array | undefined, dim: number): boolean {
  return dim > 0 && vector instanceof Float32Array && vector.length === dim && vector.every(Number.isFinite);
}

export class EmbedUnavailableError extends Error {
  constructor(msg: string) { super(msg); this.name = "EmbedUnavailableError"; }
}

export function normalize(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let n = 0;
  for (let i = 0; i < v.length; i++) { out[i] = v[i]!; n += v[i]! * v[i]!; }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i]! /= n;
  return out;
}


export interface AiMagicEmbedderOptions {
  token: string;
  baseUrl?: string;
  model?: string;
  /** Optional assertion of the Backend's native vector length. Never truncate a different space. */
  dim?: number;
  attemptTimeoutMs?: number;
  fetch?: typeof fetch;
  isCurrent?: () => boolean;
}

const DEFAULT_MODEL = "gemini-embedding-2-preview";
export const LEGACY_INDEX_NOTICE = "Stored vectors do not match the current AI Magic Backend embedding space. Using keyword-only results. Sign in, then select Rebuild semantic index in Settings > Workspace index. The old index is kept if replacement fails.";

function disabled(message: string): Embedder {
  const unavailable = async () => { throw new EmbedUnavailableError(message); };
  return { model: "none", dim: 0, id: "none", prepare: unavailable, embed: unavailable };
}

export function aimagicEmbedder(o: AiMagicEmbedderOptions): Embedder {
  const token = o.token.trim();
  const model = (o.model ?? DEFAULT_MODEL).replace(/^models\//i, "");
  if (!/^gemini-embedding-[a-z0-9-]+$/i.test(model)) throw new EmbedUnavailableError("Select a supported AI Magic Backend embedding model or unset COATCARD_EMBED_MODEL.");
  if (o.dim !== undefined && (!Number.isSafeInteger(o.dim) || o.dim < 1)) throw new EmbedUnavailableError("COATCARD_EMBED_DIM must be a positive integer matching the Backend's native vector length.");
  const base = normalizeBaseUrl(o.baseUrl);
  const timeout = o.attemptTimeoutMs ?? 30_000;
  let dim = 0;
  const checkSession = () => {
    if (!token || o.isCurrent?.() === false) throw new EmbedUnavailableError("Sign in to AI Magic to use semantic indexing. The session changed or is unavailable.");
  };
  return {
    model, get dim() { return dim; }, maxBatch: 32,
    id: "aimagic:backend-v2:" + model, provider: "aimagic",
    async prepare() { checkSession(); },
    async embed(texts, _kind, signal) {
      checkSession();
      signal?.throwIfAborted();
      if (!texts.length) return [];
      const deadline = AbortSignal.timeout(timeout);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let res: Response;
      let data: { model?: unknown; embedding?: { values?: unknown }; embeddings?: Array<{ values?: unknown }> };
      try {
        res = await gatewayFetch(base, "/v1/embeddings", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + token },
          body: JSON.stringify({ text: texts.length === 1 ? texts[0] : texts, model }),
          signal: requestSignal,
        }, o.fetch);
        if (!res.ok) throw new EmbedUnavailableError("AI Magic Backend embeddings returned HTTP " + res.status + ".");
        data = await res.json();
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof EmbedUnavailableError) throw error;
        throw new EmbedUnavailableError(deadline.aborted ? "AI Magic Backend embedding request timed out." : "AI Magic Backend embeddings are unavailable.");
      }
      checkSession();
      signal?.throwIfAborted();
      const rows = Array.isArray(data?.embeddings) ? data.embeddings.map((r) => r?.values)
        : data?.embedding ? [data.embedding.values] : [];
      const native = Array.isArray(rows[0]) ? rows[0].length : 0;
      if (data?.model !== model || !native || rows.length !== texts.length || (dim && native !== dim) || (o.dim && native !== o.dim)
          || !rows.every((row) => Array.isArray(row) && row.length === native && row.every((v) => typeof v === "number" && Number.isFinite(v) && Number.isFinite(Math.fround(v))) && row.some((v) => Math.fround(v) !== 0))) {
        throw new EmbedUnavailableError("AI Magic Backend returned a different model, invalid vectors, or different-dimension embeddings. Verify the model and reindex if its vector space changed.");
      }
      dim = native;
      return (rows as number[][]).map(normalize);
    },
  };
}

/** No local or direct provider fallback. Legacy auto/gemini aliases already permitting Backend egress may use it. */
export function embedderFromEnv(env: NodeJS.ProcessEnv = process.env, deps: { fetch?: typeof fetch } = {}): Embedder | null {
  const route = (env.COATCARD_EMBED_PROVIDER || "aimagic").trim().toLowerCase();
  if (route === "none" || route === "off") return null;
  if (!["aimagic", "auto", "gemini"].includes(route) || env.COATCARD_EMBED_URL?.trim()) {
    return disabled("Local/direct embeddings are disabled. Set COATCARD_EMBED_PROVIDER=aimagic and remove COATCARD_EMBED_URL to opt in to Backend embeddings, or use none for keyword-only.");
  }
  const token = (env.AIMAGIC_TOKEN ?? "").trim();
  if (!token) return disabled("Sign in to AI Magic to use semantic indexing. Search is keyword-only until then.");
  const width = env.COATCARD_EMBED_DIM?.trim();
  try {
    return aimagicEmbedder({
      token, baseUrl: env.AIMAGIC_BASE_URL?.trim() || undefined, model: env.COATCARD_EMBED_MODEL?.trim() || undefined,
      dim: width ? Number(width) : undefined, fetch: deps.fetch,
      isCurrent: () => (env.AIMAGIC_TOKEN ?? "").trim() === token,
    });
  } catch (error) {
    return disabled(error instanceof EmbedUnavailableError ? error.message : "The AI Magic Backend origin is not approved. Reset AIMAGIC_BASE_URL to the approved gateway.");
  }
}
