import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { canUseCoatcardLive, startCoatcardLive } from "./liveGateway.js";
import { boundedNativeLiveBuildVersion } from "../shared/nativeLiveBuildVersion.mjs";

class SocketFixture extends EventTarget {
  protocol = "aimagic-live.v1";
  readyState = 1;
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  send = vi.fn();
  close = vi.fn();
  frame(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
}

const site = "https://aimagicbackend.onrender.com";
const identity = { installationId: "fixture-device", accessToken: "fixture-native-token" };
const ticket = {
  installation_id: identity.installationId, session_id: "d27f4203-3951-4ab0-92a6-29fd7d111434", ticket: "fixture-single-use-secret",
  ticket_expires_at: new Date(Date.now() + 65_000).toISOString(), connect_path: "/v1/ai/live/connect",
  subprotocol: "aimagic-live.v1", limits: { max_audio_frame_bytes: 4096, max_message_bytes: 65_536 },
};
const setup = () => {
  const ws = new SocketFixture();
  const socket = vi.fn(() => ws);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(ticket, { status: 201 }));
  const events = { onAudio: vi.fn(), onText: vi.fn(), onClose: vi.fn(), onInterrupted: vi.fn(), onAuthExpiring: vi.fn(), onSessionDeadline: vi.fn(), onCaption: vi.fn(), onTurnComplete: vi.fn(), onDraining: vi.fn(), onProviderGoingAway: vi.fn() };
  const cancel = new AbortController();
  return { ws, socket, fetch, events, cancel, args: { identity, fetch, socket, events, signal: cancel.signal } };
};

describe("Coatcard native Live client", () => {
  it("keeps build metadata on the private one-shot identity and ignores renderer spoofing", async () => {
    const server = readFileSync(new URL("./server.ts",import.meta.url),"utf8");
    const start=server.indexOf('if (m.method === "voice.identity")');
    const end=server.indexOf('if (m.method === "secrets.apply")',start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const branch="(async () => { "+server.slice(start,end)+" })()";
    const run = async (id: unknown, appVersion: unknown) => {
      const context = {m:{method:"voice.identity",id,params:{identity:{...identity,appVersion}}},
        boundedNativeLiveBuildVersion,nextVoiceIdentity:undefined,registerSecret:vi.fn(),out:vi.fn()};
      await runInNewContext(branch,context);
      return context;
    };
    const renderer = await run(1,"9.0.0");
    expect(renderer.out).toHaveBeenCalledWith({id:1,error:"forbidden"});
    expect(renderer.nextVoiceIdentity).toBeUndefined();
    const main = await run("m:1","2.0.0-alpha.1+sha");
    expect(main.nextVoiceIdentity).toMatchObject({...identity, appVersion:"2.0.0-alpha.1+sha", validUntil:expect.any(Number)});
    const invalid = await run("m:2"," 2.0.0 ");
    expect(invalid.nextVoiceIdentity).toMatchObject(identity);
    expect(invalid.nextVoiceIdentity).not.toHaveProperty("appVersion");
  });

  it("sends version on admission only, not status, cancellation or the socket", async () => {
    const s=setup();
    const withVersion={...s.args,identity:{...identity,appVersion:"1.2.3-rc.1+test"}};
    s.fetch.mockResolvedValueOnce(Response.json({product:"coatcard",capabilities:{live:true}}));
    expect(await canUseCoatcardLive(withVersion)).toBe(true);
    const opening=startCoatcardLive(withVersion);
    const rejected=expect(opening).rejects.toThrow("fixture stopped");
    await vi.waitFor(()=>expect(s.socket).toHaveBeenCalledOnce());
    s.cancel.abort(Error("fixture stopped"));
    await rejected;
    await vi.waitFor(()=>expect(s.fetch).toHaveBeenCalledTimes(3));
    expect(s.fetch.mock.calls.map(([url,init])=>[url,new Headers(init?.headers).get("X-Coatcard-App-Version")])).toEqual([
      [site+"/v1/ai/status",null],
      [site+"/v1/ai/live/sessions","1.2.3-rc.1+test"],
      [site+"/v1/ai/live/sessions/"+ticket.session_id,null],
    ]);
    expect(s.socket).toHaveBeenCalledWith("wss://aimagicbackend.onrender.com/v1/ai/live/connect",["aimagic-live.v1","ticket."+ticket.ticket]);
  });

  it.each([undefined,"1.2","1.2.3\n","0.02.0","1.2.3+"+"x".repeat(59),"1.2.3+révision"])(
    "omits absent or invalid optional version without retrying admission (%s)",async appVersion=>{
      const s=setup();
      s.fetch.mockResolvedValueOnce(Response.json({}, {status:503}));
      await expect(startCoatcardLive({...s.args,identity:{...identity,appVersion}})).rejects.toThrow();
      expect(s.fetch).toHaveBeenCalledOnce();
      const headers = new Headers(s.fetch.mock.calls[0][1]?.headers);
      expect(headers.has("X-Coatcard-App-Version")).toBe(false);
      expect(headers.get("authorization")).toBe("Bearer "+identity.accessToken);
    },
  );
  it.each([
    [401, {}, "auth_expired"],
    [403, {}, "not_enabled"],
    [429, { code: "QUOTA_EXCEEDED", limit_reason: "concurrent" }, "concurrent"],
    [429, { code: "QUOTA_EXCEEDED", limit_reason: "quota" }, "quota"],
    [429, { code: "QUOTA_EXCEEDED" }, "limit_unknown"],
    [429, { code: "QUOTA_EXCEEDED", limit_reason: "fixture-private-diagnostic" }, "limit_unknown"],
  ] as const)("LIVE-14/23 safely classifies startup HTTP %i (%s)", async (status, body, failure) => {
    const f = setup();
    f.fetch.mockResolvedValueOnce(Response.json({ ...body, detail: "fixture-private-diagnostic" }, { status }));
    const error = await startCoatcardLive(f.args).catch(value => value);
    expect(error).toMatchObject({ name: "LiveStartFailure", failure });
    expect(error.message).not.toContain("fixture-private-diagnostic");
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.socket).not.toHaveBeenCalled();
  });

  it("LIVE-14/23 bounds a malformed/oversized admission reason rather than asserting quota", async () => {
    const f = setup();
    f.fetch.mockResolvedValueOnce(new Response("x".repeat(6000), { status: 429 }));
    await expect(startCoatcardLive(f.args)).rejects.toMatchObject({ failure: "limit_unknown" });
    expect(f.socket).not.toHaveBeenCalled();
  });

  it("V14 only releases a verified owned UUID on abandonment", async () => {
    const bad = setup();
    bad.fetch.mockResolvedValueOnce(Response.json({ ...ticket, session_id: "unowned-invalid-handle" }, { status: 201 }));
    await expect(startCoatcardLive(bad.args)).rejects.toThrow("invalid connection");
    expect(bad.fetch).toHaveBeenCalledOnce();
    expect(bad.socket).not.toHaveBeenCalled();
    const s = setup();
    const pending = startCoatcardLive(s.args);
    const rejected = expect(pending).rejects.toThrow("cancelled fixture");
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.cancel.abort(new Error("cancelled fixture"));
    await rejected;
    await vi.waitFor(() => expect(s.fetch).toHaveBeenCalledTimes(2));
    expect(s.fetch.mock.calls[1]).toEqual([site + "/v1/ai/live/sessions/" + ticket.session_id,
      expect.objectContaining({ method: "DELETE", headers: { Authorization: "Bearer fixture-native-token" } })]);
    s.ws.dispatchEvent(new Event("close"));
    expect(s.fetch).toHaveBeenCalledTimes(2);
  });

  it("V15/V16 splits bounded PCM without gaps and checks prospective queued bytes", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(Response.json({ ...ticket, limits: { max_audio_frame_bytes: 641, max_message_bytes: 2000 } }, { status: 201 }));
    const opening = startCoatcardLive(s.args);
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    s.ws.send.mockClear();
    const pcm = Uint8Array.from({ length: 1284 }, (_, i) => i % 251);
    expect(session.sendAudio(pcm)).toBe(true);
    expect(s.ws.send.mock.calls.map(([part]) => part.byteLength)).toEqual([640, 640, 4]);
    expect(Buffer.concat(s.ws.send.mock.calls.map(([part]) => Buffer.from(part)))).toEqual(Buffer.from(pcm));
    session.endAudio?.();
    expect(s.ws.send).toHaveBeenLastCalledWith('{"type":"audio_end"}');
    s.ws.bufferedAmount = 1999;
    expect(session.sendAudio(new Uint8Array(2))).toBe(false);
    expect(s.ws.send).toHaveBeenCalledTimes(4);
    expect(s.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("keep up"), "backpressure");
  });

  it("V18/V20 dispatches interim independently, accepts final, and names draining without leaking provider details", async () => {
    const s = setup();
    const opening = startCoatcardLive(s.args);
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    await opening;
    s.ws.frame(JSON.stringify({ type: "transcript", role: "input", text: "par", final: false }));
    expect(s.events.onCaption).toHaveBeenCalledExactlyOnceWith("par", "user");
    expect(s.events.onText).not.toHaveBeenCalled();
    s.ws.frame(JSON.stringify({ type: "transcript", role: "input", text: "complete words", final: true }));
    expect(s.events.onText).toHaveBeenCalledExactlyOnceWith("complete words", "user");
    s.ws.frame(JSON.stringify({ type: "turn_complete" }));
    expect(s.events.onTurnComplete).toHaveBeenCalledOnce();
    s.ws.frame(JSON.stringify({ type: "warning", code: "DRAINING", message: "fixture-only diagnostic" }));
    s.ws.frame(JSON.stringify({ type: "warning", code: "DRAINING" }));
    expect(s.events.onDraining).toHaveBeenCalledOnce();
    expect(s.events.onClose).not.toHaveBeenCalled();
    expect(s.ws.close).not.toHaveBeenCalled();
    s.ws.frame(new Uint8Array([0, 0]).buffer);
    expect(s.events.onAudio).toHaveBeenCalledOnce();
    s.ws.frame(JSON.stringify({ type: "closing", code: "DRAINING" }));
    expect(s.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("restarting"), "draining");
    expect(s.fetch).toHaveBeenCalledOnce();
  });

  it("LIVE-02 sends one protocol close for explicit Stop, distinct from abrupt teardown", async () => {
    const s = setup();
    const opening = startCoatcardLive(s.args);
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    vi.useFakeTimers();
    try {
      session.closeGracefully?.();
      session.closeGracefully?.();
      expect(s.ws.send.mock.calls.slice(1)).toEqual([['{"type":"close"}']]);
      expect(session.sendAudio(new Uint8Array(2))).toBe(false);
      expect(s.ws.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2_500);
      expect(s.ws.close).toHaveBeenCalledOnce();
      expect(s.events.onClose).toHaveBeenCalledExactlyOnceWith("closed");
    } finally { vi.useRealTimers(); }
  });

  async function openedTextFixture() {
    const fixture = setup();
    const pending = startCoatcardLive(fixture.args);
    await vi.waitFor(() => expect(fixture.socket).toHaveBeenCalledOnce());
    fixture.ws.dispatchEvent(new Event("open"));
    fixture.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await pending;
    return { ...fixture, session, frame: (frame: Record<string, unknown>) => fixture.ws.frame(JSON.stringify(frame)) };
  }

  it.each([[1000, true, "completed"], [4409, true, "session_limit"], [4410, true, "revoked"], [4409, false, "limit_unconfirmed"], [1000, false, null]] as const)(
    "LIVE-19: classifies close %i clean=%s before deciding whether to let output finish", async (code, wasClean, kind) => {
      const f = await openedTextFixture();
      f.ws.frame(new Uint8Array([0, 0]).buffer);
      f.ws.dispatchEvent(Object.assign(new Event("close"), { code, wasClean }));
      expect(f.events.onAudio).toHaveBeenCalledOnce();
      if (kind !== null) expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.any(String), kind);
      else expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    },
  );

  it.each([
    ["IDLE_TIMEOUT", "idle", /idle/], ["SESSION_REVOKED", "revoked", /revoked/],
    ["FORBIDDEN", "forbidden", /could not access/], ["UPSTREAM_FAILED", "upstream_failed", /stopped responding/],
    ["GATEWAY_UNAVAILABLE", "unavailable", /temporarily unavailable/], ["RATE_LIMITED", "rate_limited", /allowed rate/],
    ["SLOW_CONSUMER", "slow_consumer", /backed up/], ["INVALID_FRAME", "invalid_frame", /could not read/],
    ["FRAME_TOO_LARGE", "frame_too_large", /exceeded/],
  ] as const)("LIVE-03: classifies terminal %s with fixed safe text", async (code, cause, copy) => {
    const f = await openedTextFixture();
    f.frame({ type: "closing", code, message: "untrusted diagnostic fixture" });
    f.ws.dispatchEvent(Object.assign(new Event("close"), { code: 1000, wasClean: true }));
    expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(copy), cause);
    expect(JSON.stringify(f.events.onClose.mock.calls)).not.toContain("untrusted diagnostic fixture");
  });

  it("LIVE-17 presents provider warning once and keeps gateway drain and terminal failure distinct", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "warning", code: "PROVIDER_GOING_AWAY", message: "fixture raw detail" });
    f.frame({ type: "warning", code: "PROVIDER_GOING_AWAY" });
    expect(f.events.onProviderGoingAway).toHaveBeenCalledExactlyOnceWith();
    expect(f.events.onDraining).not.toHaveBeenCalled();
    expect(f.ws.close).not.toHaveBeenCalled();
    f.ws.frame(new Uint8Array([1, 2]).buffer);
    expect(f.events.onAudio).toHaveBeenCalledOnce();
    f.frame({ type: "closing", code: "UPSTREAM_FAILED" });
    expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("stopped responding"), "upstream_failed");
  });

  it("LIVE-10 distinguishes empty from locally queued audio-end without duplicating the marker", async () => {
    const f = await openedTextFixture();
    expect(f.session.endAudio?.()).toEqual({ ok: true, state: "no_audio" });
    expect(f.ws.send).toHaveBeenCalledOnce(); // hello only
    expect(f.session.sendAudio(new Uint8Array(2))).toBe(true);
    expect(f.session.endAudio?.()).toEqual({ ok: true, state: "queued" });
    expect(f.session.endAudio?.()).toEqual({ ok: true, state: "no_audio" });
    expect(f.ws.send.mock.calls.filter(([frame]) => frame === '{"type":"audio_end"}')).toHaveLength(1);
    f.session.close();
  });

  it.each(["not_sent", "delivery_unknown"] as const)("LIVE-10 does not retry failed end marker: %s", async code => {
    const f = await openedTextFixture();
    expect(f.session.sendAudio(new Uint8Array(2))).toBe(true);
    if (code === "not_sent") f.ws.readyState = 2;
    else f.ws.send.mockImplementationOnce(() => { throw new Error("synthetic send failed"); });
    expect(f.session.endAudio?.()).toEqual({ ok: false, code });
    f.ws.readyState = 1;
    expect(f.session.endAudio?.()).toEqual({ ok: false, code });
    expect(f.session.sendAudio(new Uint8Array(2))).toBe(false);
    expect(f.ws.send.mock.calls.filter(([frame]) => frame === '{"type":"audio_end"}')).toHaveLength(code === "not_sent" ? 0 : 1);
    f.session.close();
  });

  it("LIVE-03: unknown terminal frames stay generic rather than becoming clean playback completion", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "closing", code: "unknown-future", message: "untrusted diagnostic fixture" });
    f.ws.dispatchEvent(Object.assign(new Event("close"), { code: 1000, wasClean: true }));
    expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("disconnected"));
  });

  it("LIVE-03: a limit notice does not claim successful close before the socket confirms it", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "closing", code: "SESSION_LIMIT" });
    expect(f.events.onClose).not.toHaveBeenCalled();
    f.ws.dispatchEvent(Object.assign(new Event("close"), { code: 4409, wasClean: true }));
    expect(f.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("session's limit"), "session_limit");
    const mismatch = await openedTextFixture();
    mismatch.frame({ type: "closing", code: "SESSION_LIMIT" });
    mismatch.ws.dispatchEvent(Object.assign(new Event("close"), { code: 1000, wasClean: true }));
    expect(mismatch.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.any(String), "limit_unconfirmed");
  });

  it("LIVE-16: forwards an empty final as a caption clear, never as chat history", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "transcript", role: "input", text: "interim words", final: false });
    f.frame({ type: "transcript", role: "input", text: "", final: true, finished: true });
    expect(f.events.onCaption.mock.calls).toEqual([["interim words", "user"], ["", "user"]]);
    expect(f.events.onText).not.toHaveBeenCalled();
    f.session.close();
  });

  it("LIVE-06: emits only the verified ready frame's deadline", async () => {
    const f = setup();
    const opening = startCoatcardLive(f.args);
    await vi.waitFor(() => expect(f.socket).toHaveBeenCalledOnce());
    f.ws.dispatchEvent(new Event("open"));
    const expires_at = new Date(Date.now() + 40_000).toISOString();
    f.ws.frame(JSON.stringify({ type: "ready", session_id: "other-session", expires_at }));
    expect(f.events.onSessionDeadline).not.toHaveBeenCalled();
    f.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id, expires_at }));
    (await opening).close();
    expect(f.events.onSessionDeadline).toHaveBeenCalledExactlyOnceWith(expires_at);
  });

  it("LIVE-15: presents ordinary visible text exactly once before turn completion, never hidden thoughts", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "text", thought: true, text: "hidden fixture" });
    f.frame({ type: "thought", text: "hidden fixture" });
    f.frame({ type: "text", text: "Synthetic " });
    f.frame({ type: "text", text: "reply." });
    expect(f.events.onText).not.toHaveBeenCalled();
    f.frame({ type: "turn_complete" });
    f.frame({ type: "turn_complete" });
    expect(f.events.onText).toHaveBeenCalledExactlyOnceWith("Synthetic reply.", "model");
    expect(f.events.onText.mock.invocationCallOrder[0]).toBeLessThan(f.events.onTurnComplete.mock.invocationCallOrder[0]);
    f.session.close();
  });

  it("LIVE-15: selects the canonical transcript without carrying it into a later turn", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "text", text: "Paired answer" });
    // Older servers omitted final on their final transcript.
    f.frame({ type: "transcript", role: "output", text: "Paired answer" });
    f.frame({ type: "text", text: "Paired answer" });
    f.frame({ type: "turn_complete" });
    expect(f.events.onText).toHaveBeenCalledExactlyOnceWith("Paired answer", "model");
    f.frame({ type: "transcript", role: "input", text: "next input", final: true });
    f.frame({ type: "text", text: "Next answer" });
    f.frame({ type: "turn_complete" });
    expect(f.events.onText.mock.calls.slice(1)).toEqual([["next input", "user"], ["Next answer", "model"]]);
    f.session.close();
  });

  it("LIVE-15: bounds visible text and never commits an interrupted or closed partial turn", async () => {
    const f = await openedTextFixture();
    f.frame({ type: "text", text: "discarded interrupted" });
    f.frame({ type: "interrupted" });
    f.frame({ type: "turn_complete" });
    expect(f.events.onText).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) f.frame({ type: "text", text: "x".repeat(32_768) });
    f.frame({ type: "turn_complete" });
    expect(f.events.onText).toHaveBeenCalledExactlyOnceWith("x".repeat(65_536) + "\n\n[Additional Live Voice text was not shown.]", "model");
    f.frame({ type: "text", text: "discarded on close" });
    f.session.close();
    f.frame({ type: "turn_complete" });
    expect(f.events.onText).toHaveBeenCalledOnce();
  });

  it("V17 rejects oversized UTF-8, unavailable socket, and thrown send without marking acceptance", async () => {
    const s = setup();
    const opening = startCoatcardLive(s.args);
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    expect(session.sendText("🙂".repeat(20_000))).toEqual({ ok: false, code: "too_large" });
    expect(s.ws.send).toHaveBeenCalledOnce();
    expect(session.sendText("small fixture")).toEqual({ ok: true });
    s.ws.readyState = 2;
    expect(session.sendText("other fixture")).toEqual({ ok: false, code: "unavailable" });
    s.ws.readyState = 1;
    s.ws.send.mockImplementationOnce(() => { throw Error("socket fixture"); });
    expect(session.sendText("other fixture")).toEqual({ ok: false, code: "unavailable" });
    expect(s.events.onClose).toHaveBeenCalledOnce();
  });

  it("V19 reports a timed authorization advisory without closing, refreshing, or confusing it with actual close", async () => {
    const s = setup();
    const opening = startCoatcardLive(s.args);
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    await opening;
    const expiresAt = new Date(Date.now() + 10_000).toISOString();
    s.ws.frame(JSON.stringify({ type: "auth_expiring", expires_at: "malformed", grace_ms: 1000 }));
    s.ws.frame(JSON.stringify({ type: "auth_expiring", expires_at: expiresAt, grace_ms: 1000 }));
    expect(s.events.onAuthExpiring).toHaveBeenCalledExactlyOnceWith({ expiresAt, graceMs: 1000 });
    expect(s.ws.close).not.toHaveBeenCalled();
    expect(s.events.onClose).not.toHaveBeenCalled();
    expect(s.fetch).toHaveBeenCalledOnce();
    s.ws.dispatchEvent(Object.assign(new Event("close"), { code: 4401 }));
    expect(s.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("expired"), "auth_expired");
  });

  it("discovers only the gateway-confirmed Coatcard native capability", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(Response.json({ product: "coatcard", capabilities: { live: false } }))
      .mockResolvedValueOnce(Response.json({ product: "flow", capabilities: { live: true } }))
      .mockResolvedValueOnce(Response.json({ product: "coatcard", capabilities: { live: true } }));
    await expect(canUseCoatcardLive(s.args)).resolves.toBe(false);
    await expect(canUseCoatcardLive(s.args)).resolves.toBe(false);
    await expect(canUseCoatcardLive(s.args)).resolves.toBe(true);
    expect(s.fetch).toHaveBeenCalledWith(site + "/v1/ai/status", expect.objectContaining({
      redirect: "error", headers: { Authorization: "Bearer fixture-native-token" },
    }));
  });

  it("waits for ready, sends binary audio only afterward and relays typed events", async () => {
    const s = setup();
    const complete = vi.fn();
    const opening = startCoatcardLive(s.args).then((client) => { complete(); return client; });
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    const [url, init] = s.fetch.mock.calls[0];
    expect(url).toBe(site + "/v1/ai/live/sessions");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: {
      Authorization: "Bearer fixture-native-token", "Idempotency-Key": expect.any(String),
    } });
    expect(JSON.parse(String(init?.body))).toEqual({ operation: "coatcard_live", model: "live_voice", tools: [] });
    expect(s.socket).toHaveBeenCalledWith("wss://aimagicbackend.onrender.com/v1/ai/live/connect", ["aimagic-live.v1", "ticket.fixture-single-use-secret"]);
    const pcm = new Uint8Array([1, 2]);
    s.ws.frame(pcm.buffer);
    expect(s.events.onAudio).not.toHaveBeenCalled();
    s.ws.dispatchEvent(new Event("open"));
    expect(JSON.parse(s.ws.send.mock.calls[0][0])).toEqual({ type: "hello", session_id: "d27f4203-3951-4ab0-92a6-29fd7d111434", installation_id: "fixture-device" });
    expect(complete).not.toHaveBeenCalled();
    s.ws.frame(JSON.stringify({ type: "ready", session_id: "d27f4203-3951-4ab0-92a6-29fd7d111434" }));
    const session = await opening;
    session.sendAudio(pcm);
    expect(s.ws.send).toHaveBeenLastCalledWith(pcm);
    s.ws.frame(pcm.buffer);
    s.ws.frame(JSON.stringify({ type: "transcript", role: "output", text: "fixture" }));
    s.ws.frame(JSON.stringify({ type: "interrupted" }));
    expect(s.events.onAudio).toHaveBeenCalledWith(pcm);
    expect(s.events.onText).toHaveBeenCalledWith("fixture", "model");
    expect(s.events.onInterrupted).toHaveBeenCalledOnce();
    session.endAudio?.();
    session.endAudio?.();
    expect(s.ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "audio_end" }));
    s.ws.frame(JSON.stringify({ type: "auth_expiring" }));
    s.ws.frame(JSON.stringify({ type: "transcript", role: "input", text: "hel", final: false }));
    s.ws.frame(JSON.stringify({ type: "transcript", role: "input", text: "hello", final: true }));
    s.ws.frame(JSON.stringify({ type: "transcript", role: "input", text: "", finished: true }));
    s.ws.frame(JSON.stringify({ type: "turn_complete" }));
    expect(s.events.onTurnComplete).toHaveBeenCalledOnce();
    expect(s.events.onText).toHaveBeenCalledTimes(2);
    expect(s.events.onText).toHaveBeenLastCalledWith("hello", "user");
    expect(s.events.onClose).not.toHaveBeenCalled();
    session.close();
    session.sendAudio(pcm);
    expect(s.ws.send).toHaveBeenCalledTimes(3);
    expect(s.ws.close).toHaveBeenCalledOnce();
  });

  it("opts into desktop chat and returns only one result for each authorized call", async () => {
    const s = setup();
    const chat = vi.fn(async (_request: string, _signal: AbortSignal) => "No connected inbox.");
    const opening = startCoatcardLive({ ...s.args, events: { ...s.events, onChatRequest: chat } });
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    expect(JSON.parse(String(s.fetch.mock.calls[0][1]?.body)).tools).toEqual(["maya_chat"]);
    const call = { type: "tool_call", call_id: "id-1", name: "maya_chat", args: { request: "Check my mail" } };
    s.ws.frame(JSON.stringify(call));
    expect(chat).not.toHaveBeenCalled();
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    s.ws.frame(JSON.stringify({ ...call, name: "composio_execute" }));
    s.ws.frame(JSON.stringify(call));
    s.ws.frame(JSON.stringify(call));
    await vi.waitFor(() => expect(s.ws.send).toHaveBeenCalledTimes(2));
    expect(chat).toHaveBeenCalledExactlyOnceWith("Check my mail", expect.any(AbortSignal));
    expect(JSON.parse(s.ws.send.mock.calls[1][0])).toEqual({
      type: "tool_result", call_id: "id-1", name: "maya_chat", response: { result: "No connected inbox." },
    });
    s.ws.frame(JSON.stringify({ ...call, call_id: "bad", args: { request: "mail", approve: true } }));
    expect(chat).toHaveBeenCalledOnce();
    expect(JSON.parse(s.ws.send.mock.calls[2][0]).response.error).toBeTruthy();
    session.close();
  });

  it("returns an ordinary completed desktop chat reply to voice", async () => {
    const s = setup();
    const onChatRequest = vi.fn(async () => "The synthetic outline is ready.");
    const opening = startCoatcardLive({ ...s.args, events: { ...s.events, onChatRequest } });
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    s.ws.frame(JSON.stringify({
      type: "tool_call", call_id: "outline", name: "maya_chat", args: { request: "Outline a book about Java basics" },
    }));
    await vi.waitFor(() => expect(s.ws.send).toHaveBeenCalledTimes(2));
    expect(onChatRequest).toHaveBeenCalledExactlyOnceWith("Outline a book about Java basics", expect.any(AbortSignal));
    expect(JSON.parse(s.ws.send.mock.calls[1][0])).toEqual({
      type: "tool_result", call_id: "outline", name: "maya_chat", response: { result: "The synthetic outline is ready." },
    });
    session.close();
  });

  it("reports an ordinary desktop chat failure without replaying or exposing the error", async () => {
    const s = setup();
    const onChatRequest = vi.fn(async () => { throw new Error("Synthetic internal detail"); });
    const opening = startCoatcardLive({ ...s.args, events: { ...s.events, onChatRequest } });
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    s.ws.frame(JSON.stringify({
      type: "tool_call", call_id: "book", name: "maya_chat", args: { request: "Write a book about Java basics" },
    }));
    await vi.waitFor(() => expect(s.ws.send).toHaveBeenCalledTimes(2));
    expect(onChatRequest).toHaveBeenCalledExactlyOnceWith("Write a book about Java basics", expect.any(AbortSignal));
    const response = JSON.parse(s.ws.send.mock.calls[1][0]);
    expect(response).toEqual({
      type: "tool_result", call_id: "book", name: "maya_chat",
      response: { error: expect.stringContaining("type the request there if they choose") },
    });
    expect(response.response.error).toContain("Do not retry automatically");
    expect(response.response.error).not.toContain("Synthetic internal detail");
    session.close();
  });

  it("cancels desktop work on provider cancellation and disconnect and suppresses late results", async () => {
    const s = setup();
    const signals: AbortSignal[] = [];
    const onChatRequest = (_: string, signal: AbortSignal) => new Promise<string>(resolve => {
      signals.push(signal);
      signal.addEventListener("abort", () => resolve("late"));
    });
    const opening = startCoatcardLive({ ...s.args, events: { ...s.events, onChatRequest } });
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: ticket.session_id }));
    const session = await opening;
    for (const call_id of ["one", "two"]) s.ws.frame(JSON.stringify({
      type: "tool_call", call_id, name: "maya_chat", args: { request: "help" },
    }));
    s.ws.frame(JSON.stringify({ type: "tool_cancel", call_ids: ["one"] }));
    expect(signals.map(s => s.aborted)).toEqual([true, false]);
    session.close();
    await Promise.resolve();
    expect(signals.map(s => s.aborted)).toEqual([true, true]);
    expect(s.ws.send).toHaveBeenCalledOnce();
  });

  it("fails closed on origin changes, HTTP denial, redirects and untrusted ticket paths", async () => {
    const s = setup();
    await expect(startCoatcardLive({ ...s.args, baseUrl: "https://example.invalid" })).rejects.toThrow("approved");
    expect(s.fetch).not.toHaveBeenCalled();
    s.fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://example.invalid" } }))
      .mockResolvedValueOnce(Response.json({ ...ticket, connect_path: "//example.invalid" }, { status: 201 }));
    await expect(startCoatcardLive(s.args)).rejects.toMatchObject({ failure: "not_enabled" });
    await expect(startCoatcardLive(s.args)).rejects.toMatchObject({ failure: "limit_unknown" });
    await expect(startCoatcardLive(s.args)).rejects.toThrow("approved");
    await expect(startCoatcardLive(s.args)).rejects.toThrow("invalid connection");
    expect(s.socket).not.toHaveBeenCalled();
  });

  it("releases a pending server reservation when socket creation fails", async () => {
    const s = setup();
    const id = "12345678-1234-4567-8123-123456789abc";
    s.fetch.mockResolvedValueOnce(Response.json({ ...ticket, session_id: id }, { status: 201 }));
    s.socket.mockImplementationOnce(() => { throw new Error("offline"); });
    await expect(startCoatcardLive(s.args)).rejects.toThrow("offline");
    expect(s.fetch).toHaveBeenLastCalledWith(site + "/v1/ai/live/sessions/" + id,
      expect.objectContaining({ method: "DELETE", redirect: "error" }));
  });

  it("closes a cancelled pending handshake and ignores late ready and audio", async () => {
    const s = setup();
    const pending = startCoatcardLive(s.args);
    const rejected = expect(pending).rejects.toThrow("stop fixture");
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.cancel.abort(new Error("stop fixture"));
    await rejected;
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: "d27f4203-3951-4ab0-92a6-29fd7d111434" }));
    s.ws.frame(new ArrayBuffer(2));
    expect(s.ws.close).toHaveBeenCalledOnce();
    expect(s.ws.send).not.toHaveBeenCalled();
    expect(s.events.onAudio).not.toHaveBeenCalled();
  });
});
