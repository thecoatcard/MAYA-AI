import { describe, it, expect, vi } from "vitest";
import { Rpc, LIMITS, parseLine, type Deps } from "./rpc.js";

function setup(opts: { startDelay?: number } = {}) {
  const events: any[] = [];
  const sessions: any[] = [];
  const handlers: any[] = [];
  const deps: Deps = {
    makeAgent: (h) => ({ send: async (t) => { if (t === "boom") throw new Error("key AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345 bad"); h.onText("ok"); return t; } }),
    startVoice: async (h) => {
      handlers.push(h);
      if (opts.startDelay) await new Promise((r) => setTimeout(r, opts.startDelay));
      const s = { sendAudio: vi.fn(), sendText: vi.fn(), close: vi.fn() };
      sessions.push(s);
      return s;
    },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  return { rpc, events, sessions, handlers };
}
const call = (rpc: Rpc, method: string, params?: any) => rpc.handle({ id: 1, method, params });

describe("rpc validation", () => {
  it("rejects bad params for every method", async () => {
    const { rpc } = setup();
    expect((await call(rpc, "chat.send", {})).error).toMatch(/invalid params/);
    expect((await call(rpc, "chat.send", { text: "x".repeat(LIMITS.chatText + 1) })).error).toMatch(/invalid/);
    expect((await call(rpc, "chat.send", { text: 5 })).error).toMatch(/invalid/);
    expect((await call(rpc, "voice.text", { text: "" })).error).toMatch(/invalid/);
    expect((await call(rpc, "voice.audio", { pcmBase64: "!!notb64" })).error).toMatch(/invalid/);
    expect((await call(rpc, "voice.audio", { pcmBase64: "A".repeat(LIMITS.audioB64 + 4) })).error).toMatch(/invalid/);
    expect((await call(rpc, "permission.reply", { id: 1, decision: "allow" })).error).toMatch(/invalid/);
    expect((await call(rpc, "permission.reply", {})).error).toMatch(/invalid/);
    expect((await call(rpc, "__proto__")).error).toMatch(/unknown/);
    expect((await call(rpc, "constructor")).error).toMatch(/unknown/);
  });
  it("parseLine rejects bad ids and oversize lines", () => {
    expect(parseLine('{"method":"a","id":{}}')).toBeNull();
    expect(parseLine("[]")).toBeNull();
    expect(parseLine(" ".repeat(5 * 1024 * 1024))).toBeNull();
  });
  it("redacts keys in error messages and error events", async () => {
    const { rpc, events } = setup();
    await call(rpc, "chat.send", { text: "boom" });
    await new Promise((r) => setTimeout(r, 5));
    const err = events.find((e) => e.event === "error");
    expect(JSON.stringify(err)).not.toMatch(/AIza/);
    expect(JSON.stringify(err)).toMatch(/redacted/);
  });
});

describe("permission flow", () => {
  async function pendingVoice() {
    const s = setup();
    await call(s.rpc, "voice.start");
    const p = s.handlers[0].ask({ name: "bash", risk: "write" }, { command: "rm -rf /" });
    const id = s.events.find((e) => e.event === "permission.request").data.id;
    return { ...s, p, id };
  }
  it("duplicate reply: first wins, second errors", async () => {
    const s = await pendingVoice();
    expect((await call(s.rpc, "permission.reply", { id: s.id, decision: "allow" })).result).toEqual({ ok: true });
    expect((await call(s.rpc, "permission.reply", { id: s.id, decision: "deny" })).error).toMatch(/unknown/);
    expect(await s.p).toBe("allow");
  });
  it("garbage decision means deny", async () => {
    const s = await pendingVoice();
    await call(s.rpc, "permission.reply", { id: s.id, decision: "yes please" });
    expect(await s.p).toBe("deny");
  });
  it("voice.stop and voice close deny pending and cancel cards", async () => {
    const a = await pendingVoice();
    await call(a.rpc, "voice.stop");
    expect(await a.p).toBe("deny");
    expect(a.events).toContainEqual({ event: "permission.cancel", data: { id: a.id } });
    const b = await pendingVoice();
    b.handlers[0].events.onClose("net");
    expect(await b.p).toBe("deny");
  });
  it("clientGone (window closed) denies everything pending", async () => {
    const s = await pendingVoice();
    await call(s.rpc, "client.gone");
    expect(await s.p).toBe("deny");
  });
  it("caps number of pending requests", async () => {
    const s = setup();
    await call(s.rpc, "voice.start");
    const ps = Array.from({ length: LIMITS.pendingPermissions + 1 }, () => s.handlers[0].ask({ name: "t", risk: "write" }, {}));
    expect(await ps[ps.length - 1]).toBe("deny");
    s.rpc.shutdown();
  });
});

describe("voice lifecycle", () => {
  it("concurrent voice.start creates one session without acknowledging early readiness", async () => {
    const s = setup({ startDelay: 20 });
    const [a, b] = await Promise.all([call(s.rpc, "voice.start"), call(s.rpc, "voice.start")]);
    expect(s.sessions.length).toBe(1);
    expect([a.result, b.result]).toContainEqual({ ok: false, connecting: true });
    expect([a.result, b.result]).toContainEqual({ ok: true });
    expect((await call(s.rpc, "voice.start")).result).toEqual({ ok: true, already: true });
  });
  it("stop during start closes the late session", async () => {
    const s = setup({ startDelay: 20 });
    const st = call(s.rpc, "voice.start");
    await new Promise((r) => setTimeout(r, 5));
    await call(s.rpc, "voice.stop");
    await st;
    expect(s.sessions[0].close).toHaveBeenCalled();
    expect((await call(s.rpc, "voice.text", { text: "hi" })).result).toEqual({ ok: false, code: "unavailable" });
  });
  it("stale session events are ignored after restart", async () => {
    const s = setup();
    await call(s.rpc, "voice.start");
    await call(s.rpc, "voice.stop");
    await call(s.rpc, "voice.start");
    s.handlers[0].events.onClose("old"); // must not clear the new session
    expect((await call(s.rpc, "voice.text", { text: "hi" })).result).toEqual({ ok: true });
    s.handlers[0].events.onAudio(new Uint8Array([1]));
    expect(s.events.filter((e) => e.event === "voice.audio").length).toBe(0);
  });
  it("shutdown closes voice", async () => {
    const s = setup();
    await call(s.rpc, "voice.start");
    s.rpc.shutdown();
    expect(s.sessions[0].close).toHaveBeenCalled();
  });
});
