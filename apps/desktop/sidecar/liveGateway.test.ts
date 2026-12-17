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
  const events = { onTurnComplete: vi.fn(), onAudio: vi.fn(), onText: vi.fn(), onClose: vi.fn(), onInterrupted: vi.fn() };
  const cancel = new AbortController();
  return { ws, socket, fetch, events, cancel, args: { identity, fetch, socket, events, signal: cancel.signal } };
};

describe("Coatcard native Live client", () => {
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
    await expect(startCoatcardLive(s.args)).rejects.toThrow("not enabled");
    await expect(startCoatcardLive(s.args)).rejects.toThrow("quota");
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
    s.ws.frame(JSON.stringify({ type: "ready", session_id: "fixture-session" }));
    s.ws.frame(new ArrayBuffer(2));
    expect(s.ws.close).toHaveBeenCalledOnce();
    expect(s.ws.send).not.toHaveBeenCalled();
    expect(s.events.onAudio).not.toHaveBeenCalled();
  });
});
