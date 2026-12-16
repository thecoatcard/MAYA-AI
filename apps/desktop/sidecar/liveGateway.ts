import { randomUUID } from "node:crypto";
import { registerSecret } from "@coatcard/core";
import { gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";
import type { VoiceEventsLike, VoiceSessionLike } from "./rpc.js";

const CONNECT_PATH = "/v1/ai/live/connect";
const SESSION_PATH = "/v1/ai/live/sessions";
const SUBPROTOCOL = "aimagic-live.v1";
const MAX_WAIT = 20_000;
const CLOSED = "AiMagic Live disconnected. Start voice again to reconnect.";

export interface CoatcardLiveIdentity {
  installationId: string;
  accessToken: string;
}

type Socket = Pick<WebSocket, "addEventListener" | "close" | "send" | "protocol" | "readyState" | "binaryType" | "bufferedAmount">;
interface LiveGatewayOptions {
  identity: CoatcardLiveIdentity;
  baseUrl?: string;
  signal: AbortSignal;
  events: VoiceEventsLike;
  fetch?: typeof fetch;
  socket?: (url: string, protocols: string[]) => Socket;
}

function sessionError(status: number) {
  if (status === 401) return new Error("Your AiMagic voice session expired. Sign in again.");
  if (status === 403) return new Error("AiMagic Live is not enabled for this account or device.");
  if (status === 429) return new Error("Your AiMagic Live quota is exhausted. Try again after your quota resets.");
  return new Error("AiMagic Live is temporarily unavailable. Text Chat is still available.");
}

export async function canUseCoatcardLive({ identity, baseUrl, signal, fetch }: Omit<LiveGatewayOptions, "events" | "socket">): Promise<boolean> {
  if (!identity.accessToken || !identity.installationId) return false;
  const res = await gatewayFetch(baseUrl, "/v1/ai/status", {
    method: "GET", headers: { Authorization: "Bearer " + identity.accessToken }, signal,
  }, fetch);
  if (!res.ok) return false;
  const body = await res.json();
  return body?.product === "coatcard" && body?.capabilities?.live === true;
}

export async function startCoatcardLive(o: LiveGatewayOptions): Promise<VoiceSessionLike> {
  if (!o.identity.accessToken || !o.identity.installationId) throw sessionError(401);
  const chat = o.events.onChatRequest;
  const origin = normalizeBaseUrl(o.baseUrl);
  const startSignal = AbortSignal.any([o.signal, AbortSignal.timeout(MAX_WAIT)]);
  startSignal.throwIfAborted();
  const res = await gatewayFetch(origin, SESSION_PATH, {
    method: "POST",
    headers: { Authorization: "Bearer " + o.identity.accessToken, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ operation: "coatcard_live", model: "live_voice", tools: chat ? ["maya_chat"] : [] }),
    signal: startSignal,
  }, o.fetch);
  if (res.status !== 201) throw sessionError(res.status);
  const ticket = await res.json();
  // An abandoned ticket holds a provider lease until the gateway sweep.
  function cancelTicket() {
    if (ticket?.installation_id !== o.identity.installationId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ticket?.session_id ?? "")) return;
    void gatewayFetch(origin, SESSION_PATH + "/" + ticket.session_id, {
      method: "DELETE", headers: { Authorization: "Bearer " + o.identity.accessToken },
      signal: AbortSignal.timeout(5000),
    }, o.fetch).catch(() => {}); // TTL remains the fallback when offline.
  }
  if (startSignal.aborted) { cancelTicket(); startSignal.throwIfAborted(); }
  const maxAudio = ticket?.limits?.max_audio_frame_bytes;
  const maxMessage = ticket?.limits?.max_message_bytes;
  const expiry = Date.parse(ticket?.ticket_expires_at);
  if (ticket?.installation_id !== o.identity.installationId || ticket?.connect_path !== CONNECT_PATH ||
    ticket?.subprotocol !== SUBPROTOCOL || !/^[A-Za-z0-9_-]{1,128}$/.test(ticket?.session_id ?? "") ||
    !/^[A-Za-z0-9_-]{16,512}$/.test(ticket?.ticket ?? "") || !Number.isFinite(expiry) || expiry <= Date.now() ||
    !Number.isSafeInteger(maxAudio) || maxAudio < 2 || maxAudio > 1_048_576 ||
    !Number.isSafeInteger(maxMessage) || maxMessage < 2 || maxMessage > 1_048_576) {
    cancelTicket();
    throw new Error("AiMagic Live returned invalid connection details.");
  }
  registerSecret(ticket.ticket);
  let socket: Socket;
  try {
    socket = (o.socket ?? ((url, protocols) => new WebSocket(url, protocols)))(
      origin.replace(/^https:/, "wss:") + CONNECT_PATH,
      [SUBPROTOCOL, "ticket." + ticket.ticket],
    );
  } catch (error) { cancelTicket(); throw error; }
  socket.binaryType = "arraybuffer";
  return new Promise<VoiceSessionLike>((resolve, reject) => {
    const calls = new Map<string, AbortController>();
    const seen = new Set<string>();
    function cancel(id: string) {
      const controller = calls.get(id);
      calls.delete(id);
      controller?.abort();
    }
    async function handleChat(id: string, args: unknown) {
      if (!chat || typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id) || seen.has(id)) return;
      seen.add(id);
      const controller = new AbortController();
      calls.set(id, controller);
      let response: { result: string } | { error: string };
      try {
        const request = (args as { request?: unknown } | null)?.request;
        if (typeof request !== "string" || !request.trim() || request.length > 8000 || Object.keys(args as object).length !== 1)
          throw new Error("Invalid chat request");
        response = { result: await chat(request.trim(), controller.signal) };
      } catch {
        response = { error: "Desktop chat could not complete this request. Do not retry automatically." };
      }
      if (closed || !calls.delete(id)) return;
      const frame = { type: "tool_result", call_id: id, name: "maya_chat", response };
      const data = JSON.stringify(frame);
      send(Buffer.byteLength(data) <= maxMessage ? data :
        JSON.stringify({ ...frame, response: { error: "Result too large. See desktop chat." } }));
    }
    let hasAudio = false;
    let helloSent = false, ready = false, closed = false;
    function finish(message: string, error = new Error(message)) {
      if (closed) return;
      closed = true;
      for (const id of calls.keys()) cancel(id);
      startSignal.removeEventListener("abort", abortStart);
      o.signal.removeEventListener("abort", abortActive);
      try { socket.close(); } catch { /* already closed */ }
      if (!ready) { cancelTicket(); reject(error); }
      else o.events.onClose(message);
    }
    function abortStart() { finish(CLOSED, startSignal.reason); }
    function abortActive() { finish(CLOSED, o.signal.reason); }
    function send(value: string | Uint8Array) {
      if (closed || socket.readyState !== 1) return;
      if (socket.bufferedAmount > maxMessage) { finish("AiMagic Live connection could not keep up."); return; }
      try { socket.send(typeof value === "string" ? value : Uint8Array.from(value)); }
      catch { finish(CLOSED); }
    }
    const connection: VoiceSessionLike = {
      sendAudio(pcm) {
        if (!ready || pcm.byteLength < 2 || pcm.byteLength % 2 || pcm.byteLength > maxAudio) return;
        send(pcm);
        hasAudio = true;
      },
      endAudio() {
        if (!hasAudio || closed) return;
        hasAudio = false;
        send(JSON.stringify({ type: "audio_end" }));
      },
      sendText(text) {
        if (!ready) return;
        const frame = JSON.stringify({ type: "text", text });
        if (Buffer.byteLength(frame) <= maxMessage) send(frame);
      },
      close() { finish("closed"); },
    };
    startSignal.addEventListener("abort", abortStart, { once: true });
    o.signal.addEventListener("abort", abortActive, { once: true });
    if (startSignal.aborted) { abortStart(); return; }

    socket.addEventListener("open", () => {
      if (closed) return;
      if (socket.protocol !== SUBPROTOCOL) { finish("AiMagic Live did not confirm the expected protocol."); return; }
      if (helloSent) return;
      helloSent = true;
      send(JSON.stringify({ type: "hello", session_id: ticket.session_id, installation_id: o.identity.installationId }));
    });
    socket.addEventListener("close", () => finish(CLOSED));
    socket.addEventListener("error", () => finish(CLOSED));
    socket.addEventListener("message", (event) => {
      if (closed) return;
      const data = (event as MessageEvent).data;
      if (typeof data !== "string") {
        if (ready && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= maxMessage && data.byteLength % 2 === 0)
          o.events.onAudio(new Uint8Array(data));
        return;
      }
      if (Buffer.byteLength(data) > maxMessage) { finish("AiMagic Live sent an invalid message."); return; }
      let frame;
      try { frame = JSON.parse(data); } catch { finish("AiMagic Live sent an invalid message."); return; }
      if (frame?.type === "ready" && frame.session_id === ticket.session_id && helloSent && !ready && socket.protocol === SUBPROTOCOL) {
        ready = true;
        startSignal.removeEventListener("abort", abortStart);
        resolve(connection);
        return;
      }
      if (frame?.type === "error" || frame?.type === "warning" && frame.code === "DRAINING") { finish(CLOSED); return; }
      if (!ready) return;
      // auth_expiring is advisory. The gateway enforces the actual expiration.
      if (frame?.type === "turn_complete") o.events.onTurnComplete?.();
      if (frame?.type === "interrupted") o.events.onInterrupted();
      if (frame?.type === "transcript" && frame.final !== false && frame.text && (frame.role === "input" || frame.role === "output") && typeof frame.text === "string")
        o.events.onText(frame.text, frame.role === "input" ? "user" : "model");
      if (frame?.type === "tool_call" && frame.name === "maya_chat") void handleChat(frame.call_id, frame.args);
      if (frame?.type === "tool_cancel" && Array.isArray(frame.call_ids)) {
        for (const id of frame.call_ids) cancel(id);
      }
    });
  });
}
