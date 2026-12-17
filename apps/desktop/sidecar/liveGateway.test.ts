import { describe, expect, it, vi } from "vitest";
import { canUseCoatcardLive, startCoatcardLive } from "./liveGateway.js";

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
  installation_id: identity.installationId, session_id: "fixture-session", ticket: "fixture-single-use-secret",
  ticket_expires_at: new Date(Date.now() + 65_000).toISOString(), connect_path: "/v1/ai/live/connect",
  subprotocol: "aimagic-live.v1", limits: { max_audio_frame_bytes: 4096, max_message_bytes: 65_536 },
};
const setup = () => {
  const ws = new SocketFixture();
  const socket = vi.fn(() => ws);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(ticket, { status: 201 }));
  const events = { onAudio: vi.fn(), onText: vi.fn(), onClose: vi.fn(), onInterrupted: vi.fn(), onAuthExpiring: vi.fn() };
  const cancel = new AbortController();
  return { ws, socket, fetch, events, cancel, args: { identity, fetch, socket, events, signal: cancel.signal } };
};

describe("Coatcard native Live client", () => {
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
    expect(s.events.onClose).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("expired"));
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
    expect(JSON.parse(s.ws.send.mock.calls[0][0])).toEqual({ type: "hello", session_id: "fixture-session", installation_id: "fixture-device" });
    expect(complete).not.toHaveBeenCalled();
    s.ws.frame(JSON.stringify({ type: "ready", session_id: "fixture-session" }));
    const session = await opening;
    session.sendAudio(pcm);
    expect(s.ws.send).toHaveBeenLastCalledWith(pcm);
    s.ws.frame(pcm.buffer);
    s.ws.frame(JSON.stringify({ type: "transcript", role: "output", text: "fixture" }));
    s.ws.frame(JSON.stringify({ type: "interrupted" }));
    expect(s.events.onAudio).toHaveBeenCalledWith(pcm);
    expect(s.events.onText).toHaveBeenCalledWith("fixture", "model");
    expect(s.events.onInterrupted).toHaveBeenCalledOnce();
    session.close();
    session.sendAudio(pcm);
    expect(s.ws.send).toHaveBeenCalledTimes(2);
    expect(s.ws.close).toHaveBeenCalledOnce();
  });

  it("fails closed on origin changes, HTTP denial, redirects and untrusted ticket paths", async () => {
    const s = setup();
    await expect(startCoatcardLive({ ...s.args, baseUrl: "https://example.invalid" })).rejects.toThrow("approved");
    expect(s.fetch).not.toHaveBeenCalled();
    s.fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://example.invalid" } }))
      .mockResolvedValueOnce(Response.json({ ...ticket, connect_path: "//example.invalid" }, { status: 201 }));
    await expect(startCoatcardLive(s.args)).rejects.toThrow("not enabled");
    await expect(startCoatcardLive(s.args)).rejects.toThrow("quota");
    await expect(startCoatcardLive(s.args)).rejects.toThrow("approved");
    await expect(startCoatcardLive(s.args)).rejects.toThrow("invalid connection");
    expect(s.socket).not.toHaveBeenCalled();
  });

  it("closes a cancelled pending handshake and ignores late ready and audio", async () => {
    const s = setup();
    const pending = startCoatcardLive(s.args);
    const rejected = expect(pending).rejects.toThrow("stop fixture");
    await vi.waitFor(() => expect(s.socket).toHaveBeenCalledOnce());
    s.cancel.abort(new Error("stop fixture"));
    await rejected;
    s.ws.dispatchEvent(new Event("open"));
    s.ws.frame(JSON.stringify({ type: "ready", session_id: "fixture-session" }));
    s.ws.frame(new ArrayBuffer(2));
    expect(s.ws.close).toHaveBeenCalledOnce();
    expect(s.ws.send).not.toHaveBeenCalled();
    expect(s.events.onAudio).not.toHaveBeenCalled();
  });
});
