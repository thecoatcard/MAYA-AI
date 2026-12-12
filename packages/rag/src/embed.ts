import { GoogleGenAI } from "@google/genai";
import { redactError, redactSecrets, registerSecret } from "@coatcard/core";

export type EmbedKind = "doc" | "query";

export interface Embedder {
  /** Identifies the vector space; a change invalidates stored vectors. */
  readonly model: string;
  /** Vector length; 0 until known (local models report it with the first response). */
  readonly dim: number;
  /** Vector-space identity, "provider:model" (defaults to `model`). A change re-embeds the index. */
  readonly id?: string;
  readonly provider?: string;
  /** Preferred parallel batches (local CPU servers want fewer). */
  readonly concurrency?: number;
  /** Resolve which backend is active (health probes etc.). `prefer` = the vector space of the existing index. */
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

type Fail = "quota" | "transient" | "auth" | "fatal";

/** Same taxonomy as @coatcard/models classify(), kept local so this package has no dependency on it. */
export function classifyEmbedError(e: unknown): Fail {
  const x = e as any;
  const status = Number(x?.status ?? x?.code ?? x?.error?.code);
  const msg = String(x?.message ?? e);
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(msg)) return "quota";
  if (status === 401 || status === 403 || /API key (not valid|expired)|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(msg)) return "auth";
  if (status >= 500 || /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|UNAVAILABLE|overloaded|high demand|network/i.test(msg)) return "transient";
  return "fatal";
}

function quotaCooldown(e: unknown): number {
  const msg = String((e as any)?.message ?? e);
  if (/PerDay|per day|daily/i.test(msg)) return 60 * 60_000;
  const m = /retry(?:Delay)?["':\s in]*"?(\d+(?:\.\d+)?)s/i.exec(msg);
  return m ? Math.min(Math.max(Number(m[1]) * 1000, 1000), 5 * 60_000) : 60_000;
}

export interface GeminiEmbedderOptions {
  keys: string[];
  model?: string;
  dim?: number;
  attemptTimeoutMs?: number;
  /** Longest we wait for a cooling key before giving up with EmbedUnavailableError. */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test seam: perform one embedContent call with one key. */
  call?: (key: string, req: { model: string; texts: string[]; taskType: string; dim: number; signal: AbortSignal }) => Promise<number[][]>;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); res(); }, ms);
    const onAbort = () => { clearTimeout(t); rej(signal!.reason ?? new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

async function realCall(key: string, r: { model: string; texts: string[]; taskType: string; dim: number; signal: AbortSignal }): Promise<number[][]> {
  const ai = new GoogleGenAI({ apiKey: key });
  const res = await ai.models.embedContent({
    model: r.model,
    contents: r.texts,
    config: { taskType: r.taskType, outputDimensionality: r.dim, abortSignal: r.signal },
  });
  const vs = res.embeddings?.map((e) => e.values ?? []) ?? [];
  if (vs.length !== r.texts.length || vs.some((v) => v.length !== r.dim)) throw new Error(`embedContent returned ${vs.length} vectors for ${r.texts.length} inputs (or wrong dimension)`);
  return vs;
}

/** Gemini embeddings with multi-key failover: a failing key cools down and the next one is tried. */
export function geminiEmbedder(o: GeminiEmbedderOptions): Embedder {
  const keys = [...new Set(o.keys.map((k) => k.trim()).filter(Boolean))];
  keys.forEach(registerSecret);
  const model = o.model ?? "gemini-embedding-001";
  const dim = o.dim ?? 768;
  const timeout = o.attemptTimeoutMs ?? 30_000;
  const maxWait = o.maxWaitMs ?? 20_000;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const call = o.call ?? realCall;
  const until = keys.map(() => 0);
  let turn = 0;

  async function attempt(i: number, texts: string[], taskType: string, signal?: AbortSignal): Promise<Float32Array[]> {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: any;
    try {
      const rows = await Promise.race([
        call(keys[i]!, { model, texts, taskType, dim, signal: ctl.signal }),
        new Promise<never>((_, rej) => { timer = setTimeout(() => { ctl.abort(); rej(new Error(`embed timeout after ${timeout}ms`)); }, timeout); timer.unref?.(); }),
      ]);
      return rows.map(normalize);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    model, dim, maxBatch: 64, id: `gemini:${model}`, provider: "gemini",
    async embed(texts, kind, signal) {
      if (!keys.length) throw new EmbedUnavailableError("no Gemini API keys configured");
      if (!texts.length) return [];
      const taskType = kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
      let lastErr: unknown;
      for (let tries = 0; tries < keys.length * 3 + 2; tries++) {
        if (signal?.aborted) throw signal.reason ?? new Error("aborted");
        const t = now();
        const ready: number[] = [];
        for (let j = 0; j < keys.length; j++) { const idx = (turn + j) % keys.length; if (until[idx]! <= t) ready.push(idx); }
        if (!ready.length) {
          const wait = Math.min(...until) - t;
          if (wait > maxWait) throw new EmbedUnavailableError(`all keys cooling down (${Math.ceil(wait / 1000)}s): ${redactSecrets(String((lastErr as any)?.message ?? ""))}`.trim());
          await sleep(Math.max(wait, 50), signal);
          continue;
        }
        const i = ready[0]!;
        turn = (i + 1) % keys.length;
        try {
          return await attempt(i, texts, taskType, signal);
        } catch (e) {
          if (signal?.aborted) throw e;
          redactError(e);
          lastErr = e;
          const k = classifyEmbedError(e);
          if (k === "fatal") throw e;
          until[i] = now() + (k === "quota" ? quotaCooldown(e) : k === "auth" ? 60 * 60_000 : 10_000);
        }
      }
      throw new EmbedUnavailableError(`embedding failed on every key: ${redactSecrets(String((lastErr as any)?.message ?? lastErr))}`);
    },
  };
}

export const LOCAL_INSTALL_HINT = "local embedding server not running: run `docker compose up -d embeddings`";

export interface LocalEmbedderOptions {
  url?: string;
  model?: string;
  /** Truncate (and re-normalize) vectors to this size; otherwise the model's native size is used. */
  dim?: number;
  timeoutMs?: number;
  maxBatch?: number;
  concurrency?: number;
  fetch?: typeof fetch;
}

/** Embeddings from an Ollama server (POST {url}/api/embed). The dimension is learned from the first response. */
export function localEmbedder(o: LocalEmbedderOptions = {}): Embedder & { url: string } {
  const url = (o.url || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const model = o.model || "nomic-embed-text";
  const timeout = o.timeoutMs ?? 60_000;
  const f = o.fetch ?? fetch;
  const nomic = /^nomic-embed/i.test(model);
  const self: Embedder & { url: string; _dim: number } = {
    url, model, _dim: o.dim ?? 0, id: `local:${model}`, provider: "local", maxBatch: o.maxBatch ?? 16, concurrency: o.concurrency ?? 2,
    get dim() { return self._dim; },
    async embed(texts, kind, signal) {
      if (!texts.length) return [];
      const prefix = nomic ? (kind === "query" ? "search_query: " : "search_document: ") : "";
      const ac = AbortSignal.timeout(timeout);
      const sig = signal ? AbortSignal.any([signal, ac]) : ac;
      let res: Response;
      try {
        res = await f(`${url}/api/embed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, input: texts.map((t) => prefix + t), truncate: true }), signal: sig });
      } catch (e) {
        if (signal?.aborted) throw e;
        const msg = String((e as any)?.cause?.code ?? (e as any)?.cause?.message ?? (e as any)?.message ?? e);
        if (ac.aborted) throw new EmbedUnavailableError(`local embedding server timed out after ${timeout}ms`);
        if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|ECONNRESET|EHOSTUNREACH/i.test(msg)) throw new EmbedUnavailableError(LOCAL_INSTALL_HINT);
        throw new EmbedUnavailableError(`local embedding request failed: ${msg}`);
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        if (res.status === 404) throw new EmbedUnavailableError(`embedding model "${model}" not available on the local server: run \`docker compose up -d\` (the init service pulls it) or \`ollama pull ${model}\``);
        throw new EmbedUnavailableError(`local embedding server returned ${res.status}: ${body}`);
      }
      const j: any = await res.json();
      const rows: number[][] = j?.embeddings;
      if (!Array.isArray(rows) || rows.length !== texts.length) throw new EmbedUnavailableError("local embedding server returned an unexpected response");
      let out = rows.map((r) => Float32Array.from(r));
      const native = out[0]!.length;
      if (!self._dim) self._dim = native;
      else if (native > self._dim && o.dim) out = out.map((v) => v.slice(0, self._dim));
      if (out.some((v) => v.length !== self._dim)) throw new EmbedUnavailableError(`local embedding dimension mismatch (expected ${self._dim}, got ${native})`);
      return out.map(normalize);
    },
  };
  return self;
}

export interface AiMagicEmbedderOptions {
  token: string;
  baseUrl?: string;
  model?: string;
  dim?: number;
  attemptTimeoutMs?: number;
  fetch?: typeof fetch;
}

/** Embeddings routed through AiMagic Backend (`POST /v1/embeddings`). */
export function aimagicEmbedder(o: AiMagicEmbedderOptions): Embedder {
  const token = o.token.trim();
  if (token) registerSecret(token);
  const baseUrl = (o.baseUrl?.trim() || "https://aimagicbackend.onrender.com").replace(/\/+$/, "");
  const model = o.model ?? "gemini-embedding-2-preview";
  const timeout = o.attemptTimeoutMs ?? 30_000;
  const f = o.fetch ?? fetch;
  let resolvedDim = o.dim ?? 768;

  return {
    model,
    get dim() { return resolvedDim; },
    maxBatch: 32,
    id: `aimagic:${model}`,
    provider: "aimagic",
    async embed(texts, _kind, signal) {
      if (!token) throw new EmbedUnavailableError("Sign in to AiMagic to use cloud embeddings (AIMAGIC_TOKEN not set)");
      if (!texts.length) return [];
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeout);
      timer.unref?.();
      const sig = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
      try {
        const res = await f(`${baseUrl}/v1/embeddings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ text: texts.length === 1 ? texts[0] : texts, model }),
          signal: sig,
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({})) as any;
          const msg = errBody?.error || `AiMagic embeddings returned HTTP ${res.status}`;
          throw Object.assign(new EmbedUnavailableError(msg), { status: res.status, code: errBody?.code });
        }
        const data = await res.json() as any;
        const rawVectors: number[][] = Array.isArray(data?.embeddings)
          ? data.embeddings.map((e: any) => e?.values)
          : data?.embedding?.values
            ? [data.embedding.values]
            : [];
        if (rawVectors.length !== texts.length || !rawVectors[0]?.length) {
          throw new EmbedUnavailableError(`AiMagic embeddings returned ${rawVectors.length} vectors for ${texts.length} inputs`);
        }
        const width = rawVectors[0].length;
        if (!rawVectors.every(v => Array.isArray(v) && v.length === width && v.every(Number.isFinite))) {
          throw new EmbedUnavailableError("AiMagic embeddings contained invalid or mismatched vectors.");
        }
        let vectors = rawVectors.map((v) => Float32Array.from(v));
        if (o.dim && vectors[0]!.length > o.dim) {
          vectors = vectors.map((v) => v.slice(0, o.dim));
        }
        resolvedDim = vectors[0]!.length;
        return vectors.map(normalize);
      } catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof EmbedUnavailableError) throw e;
        redactError(e);
        throw new EmbedUnavailableError(`AiMagic embeddings failed: ${redactSecrets(String((e as any)?.message ?? e))}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function probeLocal(url: string, timeoutMs = 1500, f: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await f(`${url.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    await r.arrayBuffer().catch(() => {});
    return r.ok;
  } catch { return false; }
}

export interface AutoEmbedderOptions {
  local?: Embedder | null;
  gemini?: Embedder | null;
  /** Is the local server reachable right now? */
  probe?: () => Promise<boolean>;
  probeTtlMs?: number;
  now?: () => number;
}

/** local if reachable (probe cached ~60s) -> AiMagic backend embeddings -> unavailable (callers go keyword-only). Sticky to the index's existing vector space when that backend is available. */
export function autoEmbedder(o: AutoEmbedderOptions): Embedder & { active(): Embedder | null; probes: number; prepare(prefer?: string): Promise<void> } {
  const ttl = o.probeTtlMs ?? 60_000;
  const now = o.now ?? Date.now;
  let current: Embedder | null = null;
  let upAt = -Infinity, up = false;
  const self = {
    probes: 0,
    active: () => current,
    get model() { return current?.model ?? "none"; },
    get dim() { return current?.dim ?? 0; },
    get id() { return current ? spaceId(current) : "none"; },
    get provider() { return current?.provider ?? "none"; },
    get maxBatch() { return current?.maxBatch; },
    get concurrency() { return current?.concurrency; },
    async select(prefer?: string) {
      const t = now();
      if (o.local && t - upAt >= ttl) { self.probes++; up = await (o.probe ?? (() => Promise.resolve(false)))(); upAt = t; }
      const avail = [up ? o.local : null, o.gemini].filter(Boolean) as Embedder[];
      current = avail.find((e) => spaceId(e) === prefer) ?? avail[0] ?? null;
      // Keep the result tied to this call even if another workspace selects a different backend.
      return current ?? unavailable;
    },
    async prepare(prefer?: string) { await self.select(prefer); },
    async embed(texts: string[], kind: EmbedKind, signal?: AbortSignal) {
      const backend = current ?? await self.select();
      return backend.embed(texts, kind, signal);
    },
  };
  const unavailable: Embedder = {
    model: "none", dim: 0,
    async embed() {
      throw new EmbedUnavailableError(o.local ? `no embedding backend available (${LOCAL_INSTALL_HINT}, or sign in to AiMagic)` : "no embedding backend configured");
    },
  };
  return self;
}

/**
 * COATCARD_EMBED_PROVIDER = auto (default) | local | aimagic | gemini | none
 * COATCARD_EMBED_URL (local), COATCARD_EMBED_MODEL, COATCARD_EMBED_DIM (optional).
 * Cloud embeddings route exclusively through AiMagic Backend using AIMAGIC_TOKEN.
 */
export function embedderFromEnv(env: NodeJS.ProcessEnv = process.env, deps: { fetch?: typeof fetch; probeTtlMs?: number; now?: () => number } = {}): Embedder | null {
  const provider = (env.COATCARD_EMBED_PROVIDER || "auto").trim().toLowerCase();
  if (provider === "none" || provider === "off") return null;
  const token = (env.AIMAGIC_TOKEN ?? "").trim();
  const baseUrl = env.AIMAGIC_BASE_URL?.trim() || undefined;
  const model = env.COATCARD_EMBED_MODEL?.trim() || undefined;
  const dimEnv = Number(env.COATCARD_EMBED_DIM) || undefined;
  const isCloud = (m?: string) => !!m && /^(gemini|models\/)/i.test(m);
  const url = env.COATCARD_EMBED_URL?.trim() || undefined;
  const mkLocal = () => localEmbedder({ url, model: provider === "auto" && isCloud(model) ? undefined : model, dim: dimEnv, fetch: deps.fetch });
  const mkCloud = () => (token ? aimagicEmbedder({ token, baseUrl, model: provider === "auto" && model && !isCloud(model) ? undefined : model, dim: dimEnv, fetch: deps.fetch }) : null);
  if (provider === "local") return mkLocal();
  if (provider === "aimagic" || provider === "gemini") return mkCloud();
  const local = mkLocal();
  return autoEmbedder({ local, gemini: mkCloud(), probe: () => probeLocal(local.url, 1500, deps.fetch), probeTtlMs: deps.probeTtlMs, now: deps.now });
}
