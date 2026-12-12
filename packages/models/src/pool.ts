import { redactError, registerSecret, type GenerateRequest, type Message, type ModelProvider, type StreamDelta } from "@coatcard/core";
import { createHash } from "node:crypto";
import { AiMagicError, aimagicModel, DEFAULT_AIMAGIC_BASE_URL, normalizeBaseUrl } from "./aimagic.js";
import { gemini } from "./gemini.js";

export interface Slot {
  /** Display id, e.g. "gemini-2.5-pro#2" (never contains the key). */
  id: string;
  /** Slots sharing a keyId are disabled together on auth failure. */
  keyId: string;
  /** Slots sharing a model are disabled together when the model itself is unusable. */
  model: string;
  provider: ModelProvider;
}

export type Kind = "quota" | "transient" | "auth" | "model" | "fatal";

export function classify(e: unknown): Kind {
  if (e instanceof AiMagicError && e.code === "INVALID_MODEL") return "model";
  const s = (e as any)?.status ?? (e as any)?.code;
  const msg = String((e as any)?.message ?? e);
  if (s === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) return "quota";
  if (s === 401 || s === 403 || /API key (not valid|expired)|PERMISSION_DENIED|UNAUTHENTICATED/i.test(msg)) return "auth";
  if (s === 404 || s === 408 || (typeof s === "number" && s >= 500) || /UNAVAILABLE|overloaded|DEADLINE|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(msg)) {
    return s === 404 ? "model" : "transient";
  }
  // 400s that are about this model (unknown/unsupported model or feature)
  if (/model (is )?(not found|not supported|unsupported|does not exist|is not available)|not supported|unsupported|thinking|mime ?type|media type|inline ?data|image input|modalit/i.test(msg)) return "model";
  return "fatal";
}

const COOLDOWN_MS = { quota: 60_000, transient: 10_000, model: 5 * 60_000 };
/** A daily quota will not come back within the hour; stop hammering it. */
const DAILY_QUOTA_MS = 60 * 60_000;
const MAX_RETRY_DELAY_MS = 10 * 60_000;

/** Cooldown for a 429: long for per-day quotas, the server's retryDelay (e.g. "37s") for per-minute ones. */
export function quotaCooldownMs(e: unknown): number {
  const msg = String((e as any)?.message ?? e);
  if (/per ?day|PerDay|daily/i.test(msg)) return DAILY_QUOTA_MS;
  const m = msg.match(/retry(?:Delay)?["\s:=]*(?:in\s*)?"?(\d+(?:\.\d+)?)\s*(ms|s)\b/i) ?? msg.match(/retry in (\d+(?:\.\d+)?)\s*(ms|s)?/i);
  if (m) {
    const n = parseFloat(m[1]) * (m[2]?.toLowerCase() === "ms" ? 1 : 1000);
    return Math.min(Math.max(n + 500, 1_000), MAX_RETRY_DELAY_MS);
  }
  return COOLDOWN_MS.quota;
}
/** Server-side capacity problems (503 "high demand") and hung requests (timeouts: sequentially timing out every key would take minutes) hit the model for every key, so rotating keys cannot help. */
const OVERLOAD_MS = 30_000;
const isOverload = (e: unknown) => (e as any)?.status === 503 || /high demand|overloaded|UNAVAILABLE|DEADLINE_EXCEEDED: no response/i.test(String((e as any)?.message ?? e));

export type UnavailableReason = "quota" | "overload" | "auth" | "model" | "network";

/** Every slot in the pool is cooling down, dead or failing. `message` is short and user-safe; per-slot detail is only in `.detail`. */
export class ModelsUnavailableError extends Error {
  readonly name = "ModelsUnavailableError";
  readonly code = "MODELS_UNAVAILABLE";
  constructor(
    public readonly summary: {
      counts: Record<UnavailableReason, number>;
      slots: number;
      keys: number;
      models: number;
      /** ms until the earliest slot may work again; undefined when nothing will recover on its own (e.g. all keys rejected). */
      retryAfterMs?: number;
      cause: UnavailableReason;
    },
    /** Per-slot diagnostics for logs only. Never show to users. */
    public readonly detail = "",
  ) {
    const mins = summary.retryAfterMs === undefined ? undefined : Math.max(1, Math.ceil(summary.retryAfterMs / 60_000));
    super(
      summary.cause === "auth"
        ? "The AI service rejected every API key. Check your Gemini keys."
        : `All AI models are busy or out of quota right now.${mins === undefined ? "" : ` Try again in ~${mins} min.`}`,
    );
  }
}

const reasonOf = (kind: Kind, e: unknown): UnavailableReason =>
  kind === "quota" ? "quota" : kind === "auth" ? "auth" : kind === "model" ? "model" : isOverload(e) ? "overload" : "network";

export interface PoolOptions {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Longest we will wait for a cooling slot to come back before giving up. */
  maxWaitMs?: number;
  /** Hard cap on the total time one request may spend failing over before the friendly error is thrown. Default 90s. */
  maxTotalMs?: number;
  /** Longest a single attempt may take (generate: total; stream: silence between chunks) before failing over. Default 60s. */
  attemptTimeoutMs?: number;
  /** Observability hook: called when a slot fails and the pool moves on. */
  onFallback?: (slotId: string, kind: Kind, error?: unknown) => void;
  /** Hedged requests: ms without a first token before the same request also starts on the next ready slot. "adaptive" = max(1.5s, 2x recent median TTFT of the model; 3s when unknown). 0/undefined = off. */
  hedgeMs?: number | "adaptive";
  /** "priority" (default): keep COATCARD_MODELS order. "fastest": order model groups by measured latency (EWMA TTFT). */
  routing?: "priority" | "fastest";
  /** Monotonic clock for latency measurement (tests). Default performance.now. */
  clock?: () => number;
}

const hasTimer = (t: any) => (t?.unref?.(), t);
const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(signal.reason);
    const t = setTimeout(() => (signal?.removeEventListener("abort", onAbort), res()), ms);
    const onAbort = () => (clearTimeout(t), rej(signal!.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const groupByModel = (ready: Slot[]) => {
  const groups = new Map<string, Slot[]>();
  for (const s of ready) (groups.get(s.model) ?? groups.set(s.model, []).get(s.model)!).push(s);
  return [...groups.values()];
};
const rotateGroups = (groups: Slot[][], turn: number) => groups.flatMap((g) => g.map((_, i) => g[(i + turn) % g.length]));

/**
 * Runs one attempt with a deadline. The attempt's signal fires on caller abort or timeout; a provider that ignores
 * the signal is still abandoned (Promise.race) so a hung request can never block failover. `touch` re-arms the
 * deadline (streaming: silence timeout rather than total time).
 */
async function guarded<T>(outer: AbortSignal | undefined, ms: number, fn: (signal: AbortSignal, touch: () => void) => Promise<T>, total = false): Promise<T> {
  outer?.throwIfAborted();
  const ctrl = new AbortController();
  let rejectTimeout!: (e: unknown) => void;
  const onOuter = () => { ctrl.abort(outer!.reason); rejectTimeout(outer!.reason ?? new Error("Aborted")); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const timeout = new Promise<never>((_, rej) => (rejectTimeout = rej));
  timeout.catch(() => {});
  const arm = () => {
    if (finished || ctrl.signal.aborted) return;
    clearTimeout(timer);
    timer = hasTimer(setTimeout(() => {
      const e = Object.assign(new Error(total ? "DEADLINE_EXCEEDED: total request time exceeded"
        : `DEADLINE_EXCEEDED: no response within ${Math.round(ms / 1000)}s`), { status: 408 });
      ctrl.abort(e);
      rejectTimeout(e);
    }, ms));
  };
  arm();
  outer?.addEventListener("abort", onOuter, { once: true });
  try {
    const work = fn(ctrl.signal, arm);
    work.catch(() => {}); // abandoned work must not become an unhandled rejection
    return await Promise.race([work, timeout]);
  } finally {
    finished = true;
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  }
}

export interface ModelLatency {
  /** EWMA of time-to-first-token (ms), streaming calls only. */
  ttftMs?: number;
  /** EWMA of total call time (ms). */
  totalMs?: number;
  /** Median of the most recent streaming TTFTs (ms). */
  medianTtftMs?: number;
  samples: number;
}
export interface PoolStats {
  /** Extra concurrent attempts started because the first one was slow. */
  hedgesStarted: number;
  /** Hedged attempts that returned first. */
  hedgesWon: number;
  /** Failed attempts that moved the pool on to another slot. */
  fallbacks: number;
  models: Record<string, ModelLatency>;
}
export type PoolProvider = ModelProvider & { stats(): PoolStats };

const EWMA_ALPHA = 0.3;
const WINDOW = 12;
const HEDGE_MIN_MS = 1500;
const HEDGE_COLD_MS = 3000;
const ewma = (prev: number | undefined, x: number) => (prev === undefined ? x : prev + EWMA_ALPHA * (x - prev));
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] + (s.length % 2 === 0 ? (s[s.length / 2] - s[s.length / 2 - 1]) / 2 : 0) : undefined; };

interface Attempt {
  slot: Slot;
  ac: AbortController;
  buf: StreamDelta[];
  t0: number;
  ttft?: number;
  cancelled: boolean;
  done: boolean;
  hedge: boolean;
  promise: Promise<{ ok: true; m: Message } | { ok: false; e: unknown }>;
}
type Call = (slot: Slot, request: GenerateRequest, touch: () => void, att: { delta(d: StreamDelta): void; chunk(): void }) => Promise<Message>;

class MalformedFunctionCallError extends Error {
  readonly code = "MALFORMED_FUNCTION_CALL";
  constructor() { super("The model returned an invalid tool call (MALFORMED_FUNCTION_CALL)."); }
}

const TOOL_CALL_REPAIR = "The previous model attempt produced an invalid tool call. Continue from the existing conversation and tool results. If another tool is needed, send one function call using the exact declared name and arguments that match its schema. If no tool is needed, respond in plain text.";

export function fallbackPool(slots: Slot[], o: PoolOptions = {}): PoolProvider {
  const now = o.now ?? Date.now;
  const clock = o.clock ?? (() => performance.now());
  const sleep = o.sleep ?? defaultSleep;
  const maxWait = o.maxWaitMs ?? 30_000;
  const maxTotal = o.maxTotalMs ?? 90_000;
  const attemptMs = o.attemptTimeoutMs ?? 60_000;
  const routing = o.routing ?? "priority";
  let rr = 0;
  const slotUntil = new Map<string, number>();
  const modelUntil = new Map<string, number>();
  const deadKeys = new Set<string>();
  const lat = new Map<string, { ttft?: number; total?: number; recent: number[]; n: number }>();
  const st = { hedgesStarted: 0, hedgesWon: 0, fallbacks: 0 };

  const readyAt = (s: Slot) => (deadKeys.has(s.keyId) ? Infinity : Math.max(slotUntil.get(s.id) ?? 0, modelUntil.get(s.model) ?? 0));

  const record = (model: string, total: number, ttft?: number) => {
    const l = lat.get(model) ?? lat.set(model, { recent: [], n: 0 }).get(model)!;
    l.total = ewma(l.total, total);
    if (ttft !== undefined) { l.ttft = ewma(l.ttft, ttft); l.recent.push(ttft); if (l.recent.length > WINDOW) l.recent.shift(); }
    l.n++;
  };
  /** Lower is faster; unmeasured models score 0 so they get explored first. */
  const score = (model: string) => { const l = lat.get(model); return l ? (l.ttft ?? l.total ?? 0) : 0; };
  const hedgeDelay = (model: string): number => {
    const h = o.hedgeMs;
    if (h === undefined || h === 0) return 0;
    if (typeof h === "number") return h;
    const med = median(lat.get(model)?.recent ?? []);
    return med === undefined ? HEDGE_COLD_MS : Math.max(HEDGE_MIN_MS, 2 * med);
  };
  const order = (ready: Slot[], turn: number): Slot[] => {
    const groups = groupByModel(ready);
    // Default keeps COATCARD_MODELS priority exactly. "fastest" reorders model groups by measured latency (stable).
    if (routing === "fastest") groups.sort((a, b) => score(a[0].model) - score(b[0].model));
    return rotateGroups(groups, turn);
  };

  /** Shared failover loop; `call` runs one attempt on a slot, `onFail` lets streaming discard partial output. */
  async function run(
    req: GenerateRequest,
    call: Call,
    sink?: { emit(d: StreamDelta): void; onFail(): void },
  ): Promise<Message> {
    // Attempts can reset their silence timer, never this shared deadline (including hedges and cooldowns).
    return guarded(req.signal, maxTotal, signal => runAttempts({ ...req, signal }, call, sink), true);
  }

  async function runAttempts(
    req: GenerateRequest,
    call: Call,
    sink?: { emit(d: StreamDelta): void; onFail(): void },
  ): Promise<Message> {
    const errors: string[] = [];
    const reasons = new Map<string, UnavailableReason>();
    const startedAt = now();
    let fatals = 0;
    let malformed: { model: string; error: MalformedFunctionCallError } | undefined;
    let waited = 0;
    const turn = rr++;

    const unavailable = (retryAfterMs?: number) => {
      const counts: Record<UnavailableReason, number> = { quota: 0, overload: 0, auth: 0, model: 0, network: 0 };
      for (const r of reasons.values()) counts[r]++;
      const cause = (Object.keys(counts) as UnavailableReason[]).reduce((a, b) => (counts[b] > counts[a] ? b : a), "quota" as UnavailableReason);
      return new ModelsUnavailableError(
        { counts, slots: slots.length, keys: new Set(slots.map((x) => x.keyId)).size, models: new Set(slots.map((x) => x.model)).size, retryAfterMs, cause },
        errors.length ? [...new Set(errors)].join(", ") : "no slot was ready",
      );
    };

    /** Bookkeeping for one failed attempt; throws when the error should surface. */
    const handleFail = (slot: Slot, e: unknown) => {
      req.signal?.throwIfAborted();
      sink?.onFail();
      redactError(e);
      // All AiMagic slots share one account and server. A new model can't fix rejected
      // inputs, expired sessions, maintenance or account limits (including proxy 429s).
      if (e instanceof AiMagicError &&
          ((e.status >= 400 && e.status < 500 && e.status !== 408 && !(e.status === 400 && e.code === "INVALID_MODEL")) ||
           ["MAINTENANCE_MODE", "GENERATION_DISABLED", "SERVICE_STARTING"].includes(e.code))) throw e;
      if (e instanceof MalformedFunctionCallError) {
        errors.push(`${slot.id}: malformed tool call`);
        st.fallbacks++;
        o.onFallback?.(slot.id, "fatal", e);
        if (malformed) throw e;
        malformed = { model: slot.model, error: e };
        return;
      }
      const kind = classify(e);
      errors.push(`${slot.id}: ${kind}`);
      if (kind !== "fatal") reasons.set(slot.id, reasonOf(kind, e));
      st.fallbacks++;
      o.onFallback?.(slot.id, kind, e);
      if (kind === "fatal") {
        // Probably a bad request; give one other model a chance, then surface it.
        if (++fatals >= 2) throw e;
      } else if (kind === "auth") deadKeys.add(slot.keyId);
      else if (kind === "model") modelUntil.set(slot.model, now() + COOLDOWN_MS.model);
      else if (kind === "transient" && isOverload(e)) modelUntil.set(slot.model, now() + OVERLOAD_MS);
      else slotUntil.set(slot.id, now() + (kind === "quota" ? quotaCooldownMs(e) : COOLDOWN_MS[kind]));
    };

    /**
     * One slot, optionally hedged: if it has produced nothing after the hedge delay, the same (idempotent) request also
     * starts on the next ready slot. The first attempt to produce output wins; the other is aborted and never emits.
     * Returns the reply, or undefined if every started attempt failed (already recorded).
     */
    async function attempt(primary: Slot, ready: Slot[], used: Set<Slot>): Promise<Message | undefined> {
      const atts: Attempt[] = [];
      let winner: Attempt | undefined;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      const clean = errors.length > 0;
      const cancelOthers = (keep: Attempt) => {
        for (const x of atts) if (x !== keep && !x.done) { x.cancelled = true; x.ac.abort(new Error("hedge: another attempt won")); }
      };
      const claim = (a: Attempt) => {
        if (winner || a.cancelled) return;
        winner = a;
        clearTimeout(hedgeTimer);
        a.ttft = clock() - a.t0;
        cancelOthers(a);
        if (a.hedge) st.hedgesWon++;
        for (const d of a.buf.splice(0)) sink?.emit(d);
        req.onFirstChunk?.();
      };
      const start = (slot: Slot, hedge: boolean): Attempt => {
        used.add(slot);
        const ac = new AbortController();
        const link = () => ac.abort(req.signal!.reason);
        req.signal?.addEventListener("abort", link, { once: true });
        if (req.signal?.aborted) link();
        // Provider-native payloads (thought signatures) are only valid for the model that made them,
        // so after any failure (or on another model) we replay the portable parts instead.
        const messages = !clean && slot.model === primary.model ? req.messages : req.messages.map(({ raw, ...m }) => m);
        const a: Attempt = { slot, ac, buf: [], t0: clock(), cancelled: false, done: false, hedge, promise: undefined as any };
        const hooks = {
          delta: (d: StreamDelta) => {
            if (a.done || a.cancelled || ac.signal.aborted) return;
            if (winner === a) return sink?.emit(d);
            if (winner) return;
            a.buf.push(d);
            if (d.type === "text" || d.type === "thought") claim(a);
          },
          chunk: () => { if (!a.done && !ac.signal.aborted) claim(a); },
        };
        const system = malformed ? `${req.system}\n\n${TOOL_CALL_REPAIR}` : req.system;
        a.promise = guarded(ac.signal, attemptMs, async (signal, touch) => {
          const reply = await call(slot, { ...req, system, messages, signal, onFirstChunk: hooks.chunk }, touch, hooks);
          // Even a partial reply with text or calls is invalid when this finish reason is set.
          if (reply.finishReason === "MALFORMED_FUNCTION_CALL") throw new MalformedFunctionCallError();
          return reply;
        }).then(
          (m) => (req.signal?.removeEventListener("abort", link), { ok: true as const, m }),
          (e) => (req.signal?.removeEventListener("abort", link), { ok: false as const, e }),
        );
        atts.push(a);
        return a;
      };

      try {
        start(primary, false);
        let hedgeFired: Promise<"hedge"> | undefined;
        const delay = hedgeDelay(primary.model);
        if (delay > 0) hedgeFired = new Promise((res) => { hedgeTimer = hasTimer(setTimeout(() => res("hedge"), delay)); });
        let hedgeDone = !hedgeFired;
        for (;;) {
          const live = atts.filter((a) => !a.done);
          if (!live.length) return undefined;
          const events: Promise<any>[] = live.map((a) => a.promise.then((r) => ({ a, r })));
          if (!hedgeDone && !winner && hedgeFired) events.push(hedgeFired);
          const ev = await Promise.race(events);
          if (ev === "hedge") {
            hedgeDone = true;
            const t = now();
            const next = ready.find((s) => !used.has(s) && readyAt(s) <= t);
            if (next && !req.signal?.aborted && t - startedAt < maxTotal) { st.hedgesStarted++; start(next, true); }
            continue;
          }
          const { a, r } = ev as { a: Attempt; r: Attempt["promise"] extends Promise<infer R> ? R : never };
          a.done = true;
          if (r.ok) {
            claim(a); // non-streaming (or silent) replies win on completion
            if (winner !== a) continue; // lost the race while finishing
            record(a.slot.model, clock() - a.t0, a.ttft !== undefined && sink ? a.ttft : undefined);
            return r.m;
          }
          if (a.cancelled) continue;
          handleFail(a.slot, r.e);
        }
      } finally {
        clearTimeout(hedgeTimer);
        for (const x of atts) if (!x.done) { x.cancelled = true; x.ac.abort(new Error("hedge: attempt finished")); }
      }
    }

    for (;;) {
      if (req.signal?.aborted) throw req.signal.reason ?? new Error("Aborted");
      const t = now();
      const ready = order(slots.filter((s) => readyAt(s) <= t), turn);
      const used = new Set<Slot>();
      for (;;) {
        req.signal?.throwIfAborted();
        if (now() - startedAt >= maxTotal) throw unavailable();
        const eligible = ready.filter((slot) => !used.has(slot) && readyAt(slot) <= now());
        const slot = (malformed && eligible.find((candidate) => candidate.model !== malformed?.model)) || eligible[0];
        if (!slot) break;
        const m = await attempt(slot, eligible, used);
        if (m) return m;
      }
      // Nothing worked (or nothing was ready). Wait for the soonest recovery rather than failing.
      const next = Math.min(...slots.map(readyAt));
      const wait = next - now();
      if (!Number.isFinite(next) || waited + wait > maxWait || now() - startedAt + wait > maxTotal) {
        if (malformed) throw malformed.error;
        throw unavailable(Number.isFinite(next) ? Math.max(wait, 0) : undefined);
      }
      const ms = Math.max(wait, 0);
      await sleep(ms, req.signal);
      waited += ms;
    }
  }

  const pool: PoolProvider = {
    generate: (req) => run(req, (slot, request) => slot.provider.generate(request)),
    stream: (req, onDelta: (d: StreamDelta) => void) => {
      let emitted = false;
      return run(
        req,
        (slot, request, touch, att) => {
          const p = slot.provider;
          if (!p.stream) return p.generate(request).then((m) => {
            if (m.finishReason === "MALFORMED_FUNCTION_CALL") return m;
            if (m.thoughts) att.delta({ type: "thought", text: m.thoughts });
            const t = m.parts.map((x) => (x.type === "text" ? x.text : "")).join("");
            if (t) att.delta({ type: "text", text: t });
            att.chunk();
            return m;
          });
          // onFirstChunk is routed through the race: only the winning attempt reaches the caller's callback.
          return p.stream({ ...request, onFirstChunk: att.chunk }, (d) => { touch(); att.delta(d); });
        },
        {
          emit: (d) => { if (d.type === "text" || d.type === "thought") emitted = true; onDelta(d); },
          onFail: () => { if (emitted) { emitted = false; onDelta({ type: "reset" }); } },
        },
      );
    },
    stats: () => ({
      ...st,
      models: Object.fromEntries([...lat].map(([m, l]) => [m, { ttftMs: l.ttft, totalMs: l.total, medianTtftMs: median(l.recent), samples: l.n }])),
    }),
  };
  return pool;
}

/**
 * Models are priority-ordered (first = preferred). For each model, keys are tried in
 * order, with the starting key rotated per slot group so load spreads across keys.
 */
export function geminiPool(opts: { keys: string[]; models: string[] }, pool: PoolOptions = {}): PoolProvider {
  if (!opts.keys.length) throw new Error("No Gemini API keys configured");
  opts.keys.forEach(registerSecret);
  if (!opts.models.length) throw new Error("No Gemini models configured");
  const slots: Slot[] = opts.models.flatMap((model, mi) =>
    opts.keys.map((_, ki) => {
      const k = (ki + mi) % opts.keys.length; // rotate start per model
      return { id: `${model}#${k + 1}`, keyId: `key${k + 1}`, model, provider: gemini({ apiKey: opts.keys[k], model }) };
    }),
  );
  return fallbackPool(slots, pool);
}

/**
 * AiMagic Backend pool: routes all model requests through the authenticated AiMagic backend
 * (`https://aimagicbackend.onrender.com`), which handles provider key rotation, fallback models,
 * and per-user rate & daily quota enforcement.
 */
export function aimagicPool(
  opts: { token: string; baseUrl?: string; models?: string[]; fetchImpl?: typeof fetch },
  pool: PoolOptions = {},
): PoolProvider {
  const token = opts.token.trim();
  if (!token) throw new Error("Sign in to AiMagic to use AI models (AIMAGIC_TOKEN not set).");
  registerSecret(token);
  const models = opts.models?.length ? opts.models : ["auto"];
  const slots: Slot[] = models.map((model, idx) => ({
    id: `aimagic:${model}#${idx + 1}`,
    keyId: "aimagic",
    model,
    provider: aimagicModel({ token, baseUrl: opts.baseUrl, model: model === "auto" ? undefined : model, fetchImpl: opts.fetchImpl }),
  }));
  return fallbackPool(slots, pool);
}

const pools = new Map<string, PoolProvider>();

/**
 * Creates a process-wide AiMagic backend pool from environment variables:
 *   AIMAGIC_TOKEN     — JWT obtained via POST /auth/verify (required)
 *   AIMAGIC_BASE_URL  — defaults to https://aimagicbackend.onrender.com
 *   COATCARD_MODELS   — optional comma-separated model names (omit to let AiMagic backend choose)
 */
export function aimagicPoolFromEnv(env = process.env, pool: PoolOptions = {}): PoolProvider {
  const split = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const token = (env.AIMAGIC_TOKEN ?? "").trim();
  const baseUrl = normalizeBaseUrl(env.AIMAGIC_BASE_URL);
  const models = split(env.COATCARD_MODELS);
  const hedge = env.COATCARD_HEDGE_MS?.trim();
  const opts: PoolOptions = {
    routing: env.COATCARD_ROUTING === "fastest" ? "fastest" : "priority",
    hedgeMs: hedge === "adaptive" ? "adaptive" : Math.max(0, Number(hedge) || 0),
    ...pool,
  };
  const make = () => aimagicPool({ token, baseUrl, models: models.length ? models : undefined }, opts);
  if (pool.onFallback || pool.now || pool.sleep || pool.clock) return make();
  const id = JSON.stringify(["aimagic", createHash("sha256").update(token).digest("hex"), baseUrl, models, opts]);
  const cached = pools.get(id);
  if (cached) return cached;
  const provider = make();
  if (pools.size >= 8) pools.delete(pools.keys().next().value!);
  pools.set(id, provider);
  return provider;
}

/**
 * Compatibility alias: all environment-based AI calls now route exclusively through AiMagic Backend.
 * Direct GEMINI_API_KEYS are no longer used.
 */
export function geminiPoolFromEnv(env = process.env, pool: PoolOptions = {}): PoolProvider {
  return aimagicPoolFromEnv(env, pool);
}

/** Fire-and-forget TLS/DNS preconnect to the AiMagic backend so the first real request skips the handshake. */
export function prewarm(host = `${normalizeBaseUrl(process.env.AIMAGIC_BASE_URL || DEFAULT_AIMAGIC_BASE_URL)}/health`): void {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    t.unref?.();
    fetch(host, { method: "GET", signal: ac.signal })
      .then(res => res.arrayBuffer()).catch(() => {}).finally(() => clearTimeout(t));
  } catch { /* best effort */ }
}
