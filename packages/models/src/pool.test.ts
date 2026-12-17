import { describe, expect, it, vi } from "vitest";
import { MalformedResponseError, type GenerateRequest, type Message } from "@coatcard/core";
import { aimagicPool, fallbackPool, ModelsUnavailableError, type Slot } from "./pool.js";

const ok = (t: string) => ({ generate: async () => ({ role: "model" as const, parts: [{ type: "text" as const, text: t }] }) });
const err = (status: number, message = "x") => ({ generate: async () => { throw Object.assign(new Error(message), { status }); } });
const slot = (id: string, keyId: string, model: string, provider: Slot["provider"]): Slot => ({ id, keyId, model, provider });
const req = { system: "", messages: [], tools: [] };
const text = async (p: ReturnType<typeof fallbackPool>) => ((await p.generate(req)).parts[0] as any).text;
const malformed: Message = { role: "model", parts: [], finishReason: "MALFORMED_FUNCTION_CALL" };

describe("AiMagic account-wide responses", () => {
  const body = (value: object, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { "content-type": "application/json" },
  });
  const scope = { token: "synthetic-account-token", models: ["first", "second", "third"] };

  it.each([
    ["RATE_LIMIT_EXCEEDED", 7, 7_000],
    ["DAILY_LIMIT_EXCEEDED", 54_321, 54_321_000],
    ["DAILY_LIMIT_EXCEEDED", 172_800, 86_400_000],
  ])("stops at one %s attempt and honors the bounded structured reset", async (code, seconds, delay) => {
    let t = 0;
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(body({ code, reset_in_seconds: seconds, error: "fixture retry in 1s" }, 429))
      .mockImplementation(() => Promise.resolve(body({ text: "ready" })));
    const pool = aimagicPool({ ...scope, fetchImpl }, { now: () => t, maxWaitMs: 0 });
    await expect(pool.generate(req)).rejects.toMatchObject({ code, retryAfterMs: delay });
    t = delay - 1;
    await expect(pool.generate(req)).rejects.toMatchObject({ code, retryAfterMs: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const other = aimagicPool({ ...scope, token: "other-fixture-token", fetchImpl }, { now: () => t });
    expect(await text(other)).toBe("ready");
    t = delay;
    expect(await text(pool)).toBe("ready");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each(["MAINTENANCE_MODE", "GENERATION_DISABLED"])("stops this turn on typed %s; an explicit later attempt can recover", async code => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(body({ code, error: "fixture" }, 503))
      .mockResolvedValueOnce(body({ text: "ready" }));
    const pool = aimagicPool({ ...scope, fetchImpl });
    await expect(pool.stream!(req, vi.fn())).rejects.toMatchObject({ status: 503, code });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await text(pool)).toBe("ready");
  });

  it("allows fallback for untyped gateway capacity and preserves local provider fallback", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(body({ code: "POOL_EXHAUSTED" }, 503))
      .mockResolvedValueOnce(body({ text: "fallback" }));
    const pool = aimagicPool({ ...scope, fetchImpl }, { maxWaitMs: 0 });
    expect(await text(pool)).toBe("fallback");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const local = fallbackPool([
      slot("first", "first", "a", { generate: async () => { throw Object.assign(new Error("quota"), { status: 429, code: "DAILY_LIMIT_EXCEEDED" }); } }),
      slot("second", "second", "b", ok("local fallback")),
    ]);
    expect(await text(local)).toBe("local fallback");
  });
});

describe("fallbackPool", () => {
  it("quota: next key takes over, exhausted slot cools down then recovers", async () => {
    let t = 0;
    const slots = [slot("a", "k1", "m", err(429)), slot("b", "k2", "m", ok("B"))];
    const p = fallbackPool(slots, { now: () => t });
    expect(await text(p)).toBe("B");
    slots[0].provider = ok("A");
    expect(await text(p)).toBe("B"); // a still cooling
    t = 61_000;
    expect(await text(p)).toBe("A");
  });
  it("does not re-dispatch a lone fatal slot in the same turn", async () => {
    const failure = Object.assign(new Error("fixture bad input"), { status: 400 });
    const generate = vi.fn(async () => { throw failure; });
    const pool = fallbackPool([slot("a", "a", "a", { generate })]);
    await expect(pool.generate(req)).rejects.toBe(failure);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("reports no observed failure cause for an empty or not-yet-eligible pool", async () => {
    await expect(fallbackPool([]).generate(req)).rejects.toMatchObject({ summary: { cause: "unknown", slots: 0 } });
    const pool = fallbackPool([slot("a", "a", "a", err(429))], { maxWaitMs: 0 });
    await expect(pool.generate(req)).rejects.toMatchObject({ summary: { cause: "quota" } });
    await expect(pool.generate(req)).rejects.toMatchObject({ summary: { cause: "unknown", retryAfterMs: expect.any(Number) } });
  });

  it("bad model (404): skips that model on every key", async () => {
    let calls = 0;
    const counting = { generate: async () => { calls++; throw Object.assign(new Error("not found"), { status: 404 }); } };
    const p = fallbackPool([slot("m1#1", "k1", "m1", counting), slot("m1#2", "k2", "m1", counting), slot("m2#1", "k1", "m2", ok("M2"))]);
    expect(await text(p)).toBe("M2");
    expect(calls).toBe(1);
  });
  it("model-specific 400 (unsupported feature) falls through instead of failing", async () => {
    const p = fallbackPool([slot("a", "k1", "m1", err(400, "thinking is not supported by this model")), slot("b", "k1", "m2", ok("M2"))]);
    expect(await text(p)).toBe("M2");
  });
  it("auth: disables the key for all its models", async () => {
    const p = fallbackPool([slot("a", "k1", "m1", err(403)), slot("a2", "k1", "m2", ok("no")), slot("b", "k2", "m1", ok("B"))]);
    expect(await text(p)).toBe("B");
  });
  it("waits for a cooldown instead of failing, when the wait is short", async () => {
    let t = 0;
    let first = true;
    const flaky = { generate: async () => { if (first) { first = false; throw Object.assign(new Error("x"), { status: 503 }); } return { role: "model" as const, parts: [{ type: "text" as const, text: "OK" }] }; } };
    const p = fallbackPool([slot("a", "k1", "m", flaky)], { now: () => t, sleep: async (ms) => { t += ms; } });
    expect(await text(p)).toBe("OK");
    expect(t).toBe(30_000); // 503 cools the whole model for 30s
  });
  it("gives up when recovery is too far away or request is genuinely bad", async () => {
    await expect(fallbackPool([slot("a", "k", "m", err(429))], { sleep: async () => {}, maxWaitMs: 1_000 }).generate(req)).rejects.toBeInstanceOf(ModelsUnavailableError);
    await expect(fallbackPool([slot("a", "k", "m1", err(400, "bad")), slot("b", "k", "m2", err(400, "bad"))]).generate(req)).rejects.toThrow("bad");
  });
  it("exhausted pool throws a compact structured error with recovery time", async () => {
    const slots: Slot[] = [];
    for (let k = 1; k <= 5; k++) for (const m of ["m1", "m2", "m3"]) slots.push(slot(`${m}#${k}`, `k${k}`, m, err(429, "RESOURCE_EXHAUSTED retry in 120s")));
    const e: any = await fallbackPool(slots, { now: () => 0, sleep: async () => {}, maxWaitMs: 1_000 }).generate(req).catch((x) => x);
    expect(e).toBeInstanceOf(ModelsUnavailableError);
    expect(e.message.length).toBeLessThan(100);
    expect(e.message).toMatch(/Try again in ~3 min/);
    expect(e.message).not.toMatch(/#/);
    expect(e.summary).toMatchObject({ cause: "quota", keys: 5, models: 3, slots: 15, retryAfterMs: 120_500 });
    expect(e.summary.counts.quota).toBe(15);
    expect(e.detail).toContain("m1#1: quota");
  });
  it("all keys rejected: auth cause, no retry time", async () => {
    const e: any = await fallbackPool([slot("a", "k1", "m", err(403))]).generate(req).catch((x) => x);
    expect(e.summary.cause).toBe("auth");
    expect(e.summary.retryAfterMs).toBeUndefined();
  });
  it("caps total failover time", async () => {
    let t = 0;
    const e: any = await fallbackPool([slot("a", "k", "m", err(503))], { now: () => t, sleep: async (ms) => { t += ms; }, maxTotalMs: 10_000 }).generate(req).catch((x) => x);
    expect(e).toBeInstanceOf(ModelsUnavailableError);
    expect(t).toBe(0);
  });
  it("bounds sequential attempts even when the last provider ignores cancellation", async () => {
    vi.useFakeTimers();
    try {
      const one = vi.fn(() => new Promise<Message>((_resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error("network"), { status: 500 })), 40);
      }));
      let lastSignal: AbortSignal | undefined;
      const two = vi.fn((r: GenerateRequest) => { lastSignal = r.signal; return new Promise<Message>(() => {}); });
      const three = vi.fn(ok("too late").generate);
      const pool = fallbackPool([
        slot("a", "a", "a", { generate: one }), slot("b", "b", "b", { generate: two }), slot("c", "c", "c", { generate: three }),
      ], { maxTotalMs: 60, attemptTimeoutMs: 100 });
      const pending = pool.generate(req).catch(e => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toBeInstanceOf(ModelsUnavailableError);
      expect(two).toHaveBeenCalledOnce();
      expect(lastSignal?.aborted).toBe(true);
      expect(three).not.toHaveBeenCalled();
      expect(pool.stats().fallbacks).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("bounds a continuously active stream, resets partial output and fences late provider deltas", async () => {
    vi.useFakeTimers();
    try {
      let late!: () => void;
      const provider = { ...ok("unused"), stream: vi.fn((_request: GenerateRequest, delta: (d: {type: "text"; text: string}) => void) => {
        late = () => delta({ type: "text", text: "late" });
        delta({ type: "text", text: "first" });
        setTimeout(() => delta({ type: "text", text: "second" }), 20);
        return new Promise<Message>(() => {});
      }) };
      const pool = fallbackPool([slot("one", "one", "one", provider)], { maxTotalMs: 35, attemptTimeoutMs: 25 });
      const onDelta = vi.fn();
      const pending = pool.stream!(req, onDelta).catch(e => e);
      await vi.advanceTimersByTimeAsync(35);
      expect(await pending).toBeInstanceOf(ModelsUnavailableError);
      late();
      expect(onDelta.mock.calls).toEqual([[{type: "text", text: "first"}], [{type: "text", text: "second"}], [{type: "reset"}]]);
      expect(pool.stats().fallbacks).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not let an ignored cooldown sleep hide the caller's cancellation", async () => {
    const ac = new AbortController();
    const stop = new Error("fixture cancelled");
    const sleep = vi.fn(() => { ac.abort(stop); return new Promise<void>(() => {}); });
    const pool = fallbackPool([slot("one", "one", "one", err(500))], { sleep });
    await expect(pool.generate({ ...req, signal: ac.signal })).rejects.toBe(stop);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("strips provider-native payloads when replaying on a different model", async () => {
    let seen: any;
    const spy = { generate: async (r: any) => { seen = r.messages; return { role: "model" as const, parts: [] }; } };
    const p = fallbackPool([slot("a", "k1", "m1", err(503)), slot("b", "k2", "m2", spy)]);
    await p.generate({ ...req, messages: [{ role: "model", parts: [], raw: { sig: 1 } }] });
    expect(seen[0].raw).toBeUndefined();
  });
});

describe("fallbackPool.stream", () => {
  const streamer = (chunks: string[], failAfter?: number) => ({
    generate: async () => ({ role: "model" as const, parts: [] }),
    stream: async (_r: any, on: (d: any) => void) => {
      for (let i = 0; i < chunks.length; i++) {
        if (failAfter === i) throw Object.assign(new Error("x"), { status: 500 });
        on({ type: "text", text: chunks[i] });
      }
      return { role: "model" as const, parts: [{ type: "text" as const, text: chunks.join("") }] };
    },
  });
  it("ignores callbacks during the timed-out winner's abort and after its replacement", async () => {
    vi.useFakeTimers();
    try {
      let late!: () => void;
      const noisy = { ...ok("unused"), stream: vi.fn((r: GenerateRequest, delta: (d: { type: "text"; text: string }) => void) => {
        delta({ type: "text", text: "partial" });
        late = () => delta({ type: "text", text: "stale" });
        r.signal?.addEventListener("abort", late, { once: true });
        return new Promise<Message>(() => {});
      }) };
      const p = fallbackPool([slot("a", "a", "a", noisy), slot("b", "b", "b", ok("replacement"))], { attemptTimeoutMs: 20 });
      const onDelta = vi.fn();
      const pending = p.stream!(req, onDelta);
      await vi.advanceTimersByTimeAsync(20);
      await expect(pending).resolves.toMatchObject({ parts: [{ type: "text", text: "replacement" }] });
      late();
      expect(onDelta.mock.calls).toEqual([[{ type: "text", text: "partial" }], [{ type: "reset" }], [{ type: "text", text: "replacement" }]]);
    } finally { vi.useRealTimers(); }
  });

  it("records silent completion duration but not a first-token sample", async () => {
    const message: Message = { role: "model", parts: [{ type: "call", id: "one", name: "fixture", args: {} }] };
    const provider = { ...ok("unused"), stream: vi.fn(async (r: GenerateRequest) => { r.onFirstChunk?.(); return message; }) };
    const pool = fallbackPool([slot("a", "a", "silent", provider)]);
    const first = vi.fn();
    await expect(pool.stream!({ ...req, onFirstChunk: first }, vi.fn())).resolves.toEqual(message);
    expect(first).not.toHaveBeenCalled();
    expect(pool.stats().models.silent).toMatchObject({ samples: 1, totalMs: expect.any(Number), ttftMs: undefined, medianTtftMs: undefined });
  });

  it("restarts on next slot after deltas and signals reset", async () => {
    const ev: any[] = [];
    const p = fallbackPool([slot("a", "k1", "m", streamer(["ab", "cd"], 1)), slot("b", "k2", "m", streamer(["X", "Y"]))]);
    const m = await p.stream!(req, (d) => ev.push(d.type === "text" ? d.text : "RESET"));
    expect(ev).toEqual(["ab", "RESET", "X", "Y"]);
    expect((m.parts[0] as any).text).toBe("XY");
  });
  it("no reset when failure precedes any delta; falls back to generate for non-streaming slots", async () => {
    const ev: string[] = [];
    const p = fallbackPool([slot("a", "k1", "m", streamer(["a"], 0)), slot("b", "k2", "m", ok("plain"))]);
    await p.stream!(req, (d) => ev.push(d.type === "text" ? d.text : "RESET"));
    expect(ev).toEqual(["plain"]);
  });
  it("overloaded model (503): moves to the next MODEL instead of cycling every key of the same model", async () => {
    let calls = 0;
    const busy = { generate: async () => { calls++; throw Object.assign(new Error("This model is currently experiencing high demand"), { status: 503 }); } };
    const p = fallbackPool([slot("m1#1", "k1", "m1", busy), slot("m1#2", "k2", "m1", busy), slot("m1#3", "k3", "m1", busy), slot("m2#1", "k1", "m2", ok("M2"))]);
    expect(await text(p)).toBe("M2");
    expect(calls).toBe(1);
  });
});

describe("terminal malformed function call", () => {
  it("does not redispatch a malformed turn even when alternate providers are ready", async () => {
    const first = vi.fn(async () => ({ ...malformed, usage: { inputTokens: 9 } }));
    const alternate = vi.fn(ok("unexpected redispatch").generate);
    const p = fallbackPool([slot("a", "k1", "m1", { generate: first }), slot("b", "k2", "m2", { generate: alternate })]);
    const toolResult: Message = { role: "user", parts: [{ type: "result", id: "done", name: "fixture_tool", output: "completed once" }] };
    await expect(p.generate({ ...req, messages: [toolResult] })).rejects.toMatchObject({
      code: "MALFORMED_FUNCTION_CALL", usage: { inputTokens: 9 },
    });
    expect(first).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ messages: [toolResult] }));
    expect(alternate).not.toHaveBeenCalled();
  });

  it("clears partial streamed text without forwarding the proposed call or choosing another model", async () => {
    const alternate = vi.fn(ok("unexpected redispatch").generate);
    const p = fallbackPool([
      slot("a", "k1", "m1", {
        generate: async () => malformed,
        stream: async (_req, emit) => {
          emit({ type: "text", text: "partial" });
          return { ...malformed, parts: [{ type: "call", id: "invalid", name: "fixture_tool", args: {} }] };
        },
      }),
      slot("b", "k1", "m2", { generate: alternate }),
    ]);
    const events: unknown[] = [];
    await expect(p.stream!(req, event => events.push(event))).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL" });
    expect(events).toEqual([{ type: "text", text: "partial" }, { type: "reset" }]);
    expect(alternate).not.toHaveBeenCalled();
  });

  it("hands an explicit malformed response to the caller without silently trying a second model", async () => {
    const first = vi.fn(async () => { throw new MalformedResponseError({ inputTokens: 4 }, "fixture-ref"); });
    const alternate = vi.fn(ok("unexpected redispatch").generate);
    const p = fallbackPool([slot("a", "k1", "m1", { generate: first }), slot("b", "k2", "m2", { generate: alternate })]);
    await expect(p.generate(req)).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", requestId: "fixture-ref" });
    expect(first).toHaveBeenCalledOnce();
    expect(alternate).not.toHaveBeenCalled();
  });

  it("does not call a lone slot again after a malformed reply", async () => {
    const generate = vi.fn(async () => malformed);
    const p = fallbackPool([slot("a", "k1", "m1", { generate })]);
    await expect(p.generate(req)).rejects.toMatchObject({ code: "MALFORMED_FUNCTION_CALL" });
    expect(generate).toHaveBeenCalledOnce();
  });
});

describe("fallbackPool hardening", () => {
  const hang = { generate: () => new Promise<never>(() => {}) };

  it("a hung request times out and fails over (provider ignores the signal)", async () => {
    const p = fallbackPool([slot("a", "k1", "m1", hang), slot("a2", "k2", "m1", hang), slot("b", "k1", "m2", ok("B"))], { attemptTimeoutMs: 30 });
    expect(await text(p)).toBe("B");
  });
  it("a hung stream with no chunks times out; a slow-but-steady stream does not", async () => {
    const hungStream = { generate: hang.generate, stream: () => new Promise<never>(() => {}) };
    const steady = {
      generate: hang.generate,
      stream: async (_r: any, on: (d: any) => void) => {
        for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 20)); on({ type: "text", text: "x" }); }
        return { role: "model" as const, parts: [{ type: "text" as const, text: "xxxxx" }] };
      },
    };
    const p1 = fallbackPool([slot("a", "k1", "m1", hungStream), slot("b", "k2", "m2", steady)], { attemptTimeoutMs: 60 });
    const m = await p1.stream!(req, () => {});
    expect((m.parts[0] as any).text).toBe("xxxxx");
    const p2 = fallbackPool([slot("s", "k1", "m", steady)], { attemptTimeoutMs: 60 });
    expect(((await p2.stream!(req, () => {})).parts[0] as any).text).toBe("xxxxx"); // 100ms total > 60ms, but never silent for 60ms
  });
  it("caller abort during a hung attempt rejects promptly and does not fail over", async () => {
    const c = new AbortController();
    const p = fallbackPool([slot("a", "k1", "m", hang), slot("b", "k2", "m", ok("B"))], { attemptTimeoutMs: 5_000 });
    const r = p.generate({ ...req, signal: c.signal });
    setTimeout(() => c.abort(new Error("Aborted")), 10);
    await expect(r).rejects.toThrow("Aborted");
  });
  it("per-day quota cools for a long time; retryDelay is honored for per-minute quota", async () => {
    let t = 0;
    const daily = err(429, "Quota exceeded for metric GenerateRequestsPerDayPerProjectPerModel-FreeTier");
    const minute = err(429, 'RESOURCE_EXHAUSTED {"retryDelay":"7s"}');
    const slots = [slot("a", "k1", "m", daily), slot("b", "k2", "m", minute), slot("c", "k3", "m", ok("C"))];
    const p = fallbackPool(slots, { now: () => t });
    expect(await text(p)).toBe("C");
    slots[0].provider = ok("A"); slots[1].provider = ok("B");
    t = 10_000; // b's 7s(+0.5) delay is over, a's daily is not
    const got = new Set<string>();
    for (let i = 0; i < 6; i++) got.add(await text(p));
    expect(got.has("A")).toBe(false);
    expect(got.has("B")).toBe(true);
    t = 61 * 60_000;
    const later = new Set<string>();
    for (let i = 0; i < 6; i++) later.add(await text(p));
    expect(later.has("A")).toBe(true);
  });
  it("spreads load across healthy keys of the same model", async () => {
    const seen: string[] = [];
    const tag = (n: string) => ({ generate: async () => (seen.push(n), { role: "model" as const, parts: [{ type: "text" as const, text: n }] }) });
    const p = fallbackPool([slot("a", "k1", "m", tag("a")), slot("b", "k2", "m", tag("b")), slot("c", "k3", "m", tag("c"))]);
    for (let i = 0; i < 6; i++) await p.generate(req);
    expect(new Set(seen).size).toBe(3);
  });
  it("never leaks keys in surfaced or reported errors", async () => {
    const leaky = err(400, "bad request https://x/v1?key=AIzaSyA1234567890abcdefghijklmnopqrstu");
    const reported: string[] = [];
    const p = fallbackPool([slot("a", "k", "m1", leaky), slot("b", "k", "m2", leaky)], { onFallback: (_i, _k, e) => reported.push(String((e as Error).message)) });
    const e: any = await p.generate(req).catch((x) => x);
    expect(e.message).not.toMatch(/AIza/);
    expect(e.stack ?? "").not.toMatch(/AIza/);
    expect(reported.join()).not.toMatch(/AIza/);
  });
  it("does not misclassify a generic 400 that merely mentions 'model' as a model outage", async () => {
    await expect(fallbackPool([slot("a", "k", "m1", err(400, "contents must alternate between user and model roles")), slot("b", "k", "m2", err(400, "contents must alternate between user and model roles"))]).generate(req)).rejects.toThrow(/alternate/);
  });
});

describe("timeouts cool the whole model", () => {
  it("a hung model is attempted once (not once per key)", async () => {
    let calls = 0;
    const hang = { generate: () => (calls++, new Promise<never>(() => {})) };
    const p = fallbackPool([slot("a", "k1", "m1", hang), slot("a2", "k2", "m1", hang), slot("a3", "k3", "m1", hang), slot("b", "k1", "m2", ok("B"))], { attemptTimeoutMs: 20 });
    expect(await text(p)).toBe("B");
    expect(calls).toBe(1);
  });
});
