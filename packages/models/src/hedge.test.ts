import { describe, expect, it } from "vitest";
import type { GenerateRequest, Message, StreamDelta } from "@coatcard/core";
import { fallbackPool, type Slot } from "./pool.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (t: string): Message => ({ role: "model", parts: [{ type: "text", text: t }] });
const req: GenerateRequest = { system: "", messages: [], tools: [] };
const slot = (id: string, keyId: string, model: string, provider: Slot["provider"]): Slot => ({ id, keyId, model, provider });

/** Streaming provider: first chunk after `first` ms, finishes after `total` ms; records aborts and calls. */
const streamer = (name: string, first: number, total: number, log: string[]) => ({
  generate: async () => msg(name),
  stream: async (r: GenerateRequest, on: (d: StreamDelta) => void) => {
    log.push(`${name}:start`);
    const aborted = new Promise<never>((_, rej) => r.signal?.addEventListener("abort", () => (log.push(`${name}:abort`), rej(new Error("Aborted")))));
    await Promise.race([sleep(first), aborted]);
    r.onFirstChunk?.();
    on({ type: "text", text: `${name}1 ` });
    await Promise.race([sleep(total - first), aborted]);
    on({ type: "text", text: `${name}2` });
    return msg(`${name}1 ${name}2`);
  },
});

describe("hedged requests", () => {
  it("slow primary: the hedge wins, the loser is aborted, and only the winner's deltas are committed", async () => {
    const log: string[] = [];
    const slots = [slot("a", "k1", "m", streamer("A", 300, 400, log)), slot("b", "k2", "m", streamer("B", 10, 30, log))];
    const p = fallbackPool(slots, { hedgeMs: 50 });
    const deltas: StreamDelta[] = [];
    let firstChunks = 0;
    const m = await p.stream!({ ...req, onFirstChunk: () => firstChunks++ }, (d) => deltas.push(d));
    expect(m.parts[0]).toMatchObject({ text: "B1 B2" });
    expect(deltas).toEqual([{ type: "text", text: "B1 " }, { type: "text", text: "B2" }]); // nothing from A, no reset
    expect(log).toContain("A:abort");
    expect(log).not.toContain("B:abort");
    expect(firstChunks).toBe(1);
    await sleep(500); // the aborted loser must never emit late
    expect(deltas).toHaveLength(2);
    expect(p.stats()).toMatchObject({ hedgesStarted: 1, hedgesWon: 1, fallbacks: 0 });
  });

  it("fast primary: no hedge is started and nothing is aborted", async () => {
    const log: string[] = [];
    const p = fallbackPool([slot("a", "k1", "m", streamer("A", 5, 10, log)), slot("b", "k2", "m", streamer("B", 5, 10, log))], { hedgeMs: 100 });
    const deltas: StreamDelta[] = [];
    await p.stream!(req, (d) => deltas.push(d));
    await sleep(150);
    expect(log).toEqual(["A:start"]);
    expect(p.stats().hedgesStarted).toBe(0);
  });

  it("primary that already streamed keeps winning even if the hedge would be faster", async () => {
    const log: string[] = [];
    const p = fallbackPool([slot("a", "k1", "m", streamer("A", 20, 200, log)), slot("b", "k2", "m", streamer("B", 1, 2, log))], { hedgeMs: 100 });
    const deltas: StreamDelta[] = [];
    const m = await p.stream!(req, (d) => deltas.push(d));
    expect(m.parts[0]).toMatchObject({ text: "A1 A2" });
    expect(log).toEqual(["A:start"]); // first chunk beat the hedge timer: no second request
  });

  it("generate (non-streaming): first completion wins, loser aborted, never both resolved", async () => {
    const aborted: string[] = [];
    const gen = (name: string, ms: number) => ({
      generate: (r: GenerateRequest) => new Promise<Message>((res, rej) => {
        const t = setTimeout(() => res(msg(name)), ms);
        r.signal?.addEventListener("abort", () => (aborted.push(name), clearTimeout(t), rej(new Error("Aborted"))));
      }),
    });
    const p = fallbackPool([slot("a", "k1", "m", gen("A", 300)), slot("b", "k2", "m", gen("B", 20))], { hedgeMs: 50 });
    const m = await p.generate(req);
    expect(m.parts[0]).toMatchObject({ text: "B" });
    expect(aborted).toEqual(["A"]);
  });

  it("a failing hedge does not poison the primary; a failing primary falls back to the hedge result", async () => {
    const log: string[] = [];
    const bad = { generate: async () => msg("x"), stream: async () => { await sleep(80); throw Object.assign(new Error("overloaded"), { status: 503 }); } };
    const p = fallbackPool([slot("a", "k1", "m1", bad), slot("b", "k2", "m2", streamer("B", 10, 20, log))], { hedgeMs: 30 });
    const deltas: StreamDelta[] = [];
    const m = await p.stream!(req, (d) => deltas.push(d));
    expect(m.parts[0]).toMatchObject({ text: "B1 B2" });
    expect(deltas.some((d) => d.type === "reset")).toBe(false);
  });

  it("replays only portable parts on a hedge to another model (no foreign thought signatures)", async () => {
    const seen: Record<string, boolean> = {};
    const spy = (name: string, ms: number) => ({ generate: async (r: GenerateRequest) => { seen[name] = r.messages.some((m) => m.raw !== undefined); await sleep(ms); return msg(name); } });
    const p = fallbackPool([slot("a", "k1", "m1", spy("A", 200)), slot("b", "k2", "m2", spy("B", 1))], { hedgeMs: 30 });
    await p.generate({ ...req, messages: [{ role: "model", parts: [], raw: { sig: 1 } }] });
    expect(seen).toEqual({ A: true, B: false });
  });

  it("disabled by default and bounded to one extra attempt", async () => {
    const log: string[] = [];
    const slow = (n: string) => streamer(n, 120, 130, log);
    const off = fallbackPool([slot("a", "k1", "m", slow("A")), slot("b", "k2", "m", slow("B"))]);
    await off.stream!(req, () => {});
    expect(log).toEqual(["A:start"]);
    log.length = 0;
    const on = fallbackPool([slot("a", "k1", "m", slow("A")), slot("b", "k2", "m", slow("B")), slot("c", "k3", "m", slow("C"))], { hedgeMs: 20 });
    await on.stream!(req, () => {});
    expect(log.filter((l) => l.endsWith(":start"))).toHaveLength(2);
  });
});

describe("latency tracking and routing", () => {
  const timed = (clockRef: { t: number }, ms: number, name: string, calls: string[]) => ({
    generate: async () => { calls.push(name); clockRef.t += ms; return msg(name); },
  });
  it("records per-model EWMA and ignores it by default (priority order intact)", async () => {
    const c = { t: 0 }, calls: string[] = [];
    const p = fallbackPool([slot("slow#1", "k1", "slow", timed(c, 900, "slow", calls)), slot("fast#1", "k1", "fast", timed(c, 100, "fast", calls))], { clock: () => c.t });
    for (let i = 0; i < 4; i++) await p.generate(req);
    expect(calls).toEqual(["slow", "slow", "slow", "slow"]);
    const s = p.stats().models;
    expect(Math.round(s.slow.totalMs!)).toBe(900);
    expect(s.fast).toBeUndefined();
  });

  it("COATCARD_ROUTING=fastest: explores unmeasured models, then prefers the lowest-latency healthy one", async () => {
    const c = { t: 0 }, calls: string[] = [];
    const p = fallbackPool([slot("slow#1", "k1", "slow", timed(c, 900, "slow", calls)), slot("fast#1", "k1", "fast", timed(c, 100, "fast", calls))], { clock: () => c.t, routing: "fastest" });
    await p.generate(req); // both unmeasured: priority order -> slow
    await p.generate(req); // slow measured (900ms), fast unmeasured -> explore fast
    await p.generate(req);
    await p.generate(req);
    expect(calls).toEqual(["slow", "fast", "fast", "fast"]);
  });

  it("fastest routing never picks an unhealthy (cooling) model", async () => {
    const c = { t: 0 }, calls: string[] = [];
    const down = { generate: async () => { calls.push("fast-down"); throw Object.assign(new Error("x"), { status: 404 }); } };
    const p = fallbackPool([slot("slow#1", "k1", "slow", timed(c, 900, "slow", calls)), slot("fast#1", "k1", "fast", down)], { clock: () => c.t, routing: "fastest", now: () => c.t });
    await p.generate(req);
    await p.generate(req);
    await p.generate(req);
    expect(calls.filter((x) => x === "fast-down")).toHaveLength(1); // model cooldown respected
    expect(calls.filter((x) => x === "slow")).toHaveLength(3);
  });

  it("adaptive hedge delay follows the model's recent median TTFT", async () => {
    // Median TTFT of ~400ms => delay max(1500, 800) = 1500ms; a 100ms primary never hedges.
    const log: string[] = [];
    const p = fallbackPool([slot("a", "k1", "m", streamer("A", 100, 120, log)), slot("b", "k2", "m", streamer("B", 1, 2, log))], { hedgeMs: "adaptive" });
    await p.stream!(req, () => {});
    expect(p.stats().models.m.medianTtftMs).toBeGreaterThanOrEqual(90);
    expect(p.stats().hedgesStarted).toBe(0);
  });
});
