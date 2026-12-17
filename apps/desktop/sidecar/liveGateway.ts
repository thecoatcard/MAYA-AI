import { randomUUID } from "node:crypto";
import { registerSecret } from "@coatcard/core";
import { gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";
import type { VoiceAudioEndReceipt, VoiceEventsLike, VoiceSessionLike } from "./rpc.js";
import { LiveStartFailure, LIVE_STOP_SETTLE_MS, voiceDisconnectNotice, type LiveCloseCause } from "../shared/liveAvailability.js";
import { boundedNativeLiveBuildVersion } from "../shared/nativeLiveBuildVersion.mjs";

const CONNECT_PATH = "/v1/ai/live/connect";
const SESSION_PATH = "/v1/ai/live/sessions";
const SUBPROTOCOL = "aimagic-live.v1";
const MAX_WAIT = 20_000;
const MAX_TURN_TEXT = 65_536;
const SESSION_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CLOSED = "AiMagic Live disconnected. Start voice again to reconnect.";
const frameCauses = new Map<string, LiveCloseCause>([
  ["DRAINING", "draining"], ["TOKEN_EXPIRED", "auth_expired"], ["SESSION_REVOKED", "revoked"],
  ["FORBIDDEN", "forbidden"], ["IDLE_TIMEOUT", "idle"], ["SESSION_LIMIT", "limit_unconfirmed"],
  ["RATE_LIMITED", "rate_limited"], ["UPSTREAM_FAILED", "upstream_failed"],
  ["GATEWAY_UNAVAILABLE", "unavailable"], ["SLOW_CONSUMER", "slow_consumer"],
  ["INVALID_FRAME", "invalid_frame"], ["FRAME_TOO_LARGE", "frame_too_large"],
]);
const socketCauses = new Map<number, LiveCloseCause>([
  [4401, "auth_expired"], [4410, "revoked"], [4403, "forbidden"], [4408, "idle"],
  [4409, "limit_unconfirmed"], [4429, "rate_limited"], [4500, "upstream_failed"],
  [4503, "unavailable"], [4508, "slow_consumer"], [4400, "invalid_frame"], [1009, "frame_too_large"],
]);

export interface CoatcardLiveIdentity {
  installationId: string;
  accessToken: string;
  appVersion?: string;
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

const MAX_LIMIT_BODY = 4096;
async function startLimitFailure(res: Response, signal: AbortSignal) {
  const reader = res.body?.getReader();
  if (!reader) return new LiveStartFailure("limit_unknown");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(MAX_LIMIT_BODY);
  let length = 0;
  try {
    signal.throwIfAborted();
    if (Number(res.headers.get("content-length")) > MAX_LIMIT_BODY) return new LiveStartFailure("limit_unknown");
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength + length > MAX_LIMIT_BODY) return new LiveStartFailure("limit_unknown");
      bytes.set(value, length); length += value.byteLength;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    if (body?.code === "QUOTA_EXCEEDED") {
      if (body.limit_reason === "concurrent") return new LiveStartFailure("concurrent");
      if (body.limit_reason === "quota") return new LiveStartFailure("quota");
    }
    return new LiveStartFailure("limit_unknown");
  } catch {
    signal.throwIfAborted();
    return new LiveStartFailure("limit_unknown");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function sessionError(status: number) {
  if (status === 401) return new LiveStartFailure("auth_expired");
  if (status === 403) return new LiveStartFailure("not_enabled");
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
  const installation = o.identity.installationId;
  const originalBearer = o.identity.accessToken;
  const appVersion = boundedNativeLiveBuildVersion(o.identity.appVersion);
  const startSignal = AbortSignal.any([o.signal, AbortSignal.timeout(MAX_WAIT)]);
  startSignal.throwIfAborted();
  const res = await gatewayFetch(origin, SESSION_PATH, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + originalBearer, "Content-Type": "application/json", "Idempotency-Key": randomUUID(),
      ...(appVersion ? { "X-Coatcard-App-Version": appVersion } : {}),
    },
    body: JSON.stringify({ operation: "coatcard_live", model: "live_voice", tools: chat ? ["maya_chat"] : [] }),
    signal: startSignal,
  }, o.fetch);
  if (res.status === 429) throw await startLimitFailure(res, startSignal);
  if (res.status !== 201) {
    void res.body?.cancel().catch(() => {});
    throw sessionError(res.status);
  }
  const ticket = await res.json();
  const cleanupId = ticket?.installation_id === installation &&
    typeof ticket?.session_id === "string" && SESSION_UUID.test(ticket.session_id) ? ticket.session_id : undefined;
  let cleanupSent = false;
  const cancelReservation = () => {
    // Only an owned handle from this response can be released; backend expiry covers unknown/offline cases.
    if (cleanupSent || !cleanupId) return;
    cleanupSent = true;
    void gatewayFetch(origin, SESSION_PATH + "/" + cleanupId, {
      method: "DELETE", headers: { Authorization: "Bearer " + originalBearer }, signal: AbortSignal.timeout(5000),
    }, o.fetch).catch(() => {});
  };
  if (startSignal.aborted) { cancelReservation(); startSignal.throwIfAborted(); }
  const maxAudio = ticket?.limits?.max_audio_frame_bytes;
  const maxMessage = ticket?.limits?.max_message_bytes;
  const expiry = Date.parse(ticket?.ticket_expires_at);
  if (ticket?.installation_id !== installation || ticket?.connect_path !== CONNECT_PATH ||
    ticket?.subprotocol !== SUBPROTOCOL || !cleanupId ||
    !/^[A-Za-z0-9_-]{16,512}$/.test(ticket?.ticket ?? "") || !Number.isFinite(expiry) || expiry <= Date.now() ||
    !Number.isSafeInteger(maxAudio) || maxAudio < 2 || maxAudio > 1_048_576 ||
    !Number.isSafeInteger(maxMessage) || maxMessage < 2 || maxMessage > 1_048_576) {
    cancelReservation();
    throw new Error("AiMagic Live returned invalid connection details.");
  }
  const helloFrame = JSON.stringify({ type: "hello", session_id: cleanupId, installation_id: installation });
  if (Buffer.byteLength(helloFrame) > maxMessage) {
    cancelReservation();
    throw new Error("AiMagic Live returned connection limits too small to start voice.");
  }
  registerSecret(ticket.ticket);
  const packetBytes = Math.floor(Math.min(maxAudio, maxMessage) / 2) * 2;
  let socket: Socket;
  try {
    socket = (o.socket ?? ((url, protocols) => new WebSocket(url, protocols)))(
      origin.replace(/^https:/, "wss:") + CONNECT_PATH, [SUBPROTOCOL, "ticket." + ticket.ticket],
    );
    socket.binaryType = "arraybuffer";
  } catch (error) { cancelReservation(); throw error; }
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
      const request = (args as { request?: unknown } | null)?.request;
      if (typeof request !== "string" || !request.trim() || request.length > 8000 || Object.keys(args as object).length !== 1) {
        response = { error: "Desktop chat could not complete this request. Do not retry automatically." };
      } else {
        try {
          response = { result: await chat(request.trim(), controller.signal) };
        } catch {
          response = {
            error: "Desktop chat did not finish this request. Ask the user to check desktop chat. They can type the request there if they choose to try again. Do not retry automatically.",
          };
        }
      }
      if (closed || !calls.delete(id)) return;
      const frame = { type: "tool_result", call_id: id, name: "maya_chat", response };
      const data = JSON.stringify(frame);
      send(Buffer.byteLength(data) <= maxMessage ? data :
        JSON.stringify({ ...frame, response: { error: "Result too large. See desktop chat." } }));
    }
    let helloSent = false, ready = false, closed = false, hasAudio = false, warnedDraining = false, warnedProviderGoAway = false, limitAnnounced = false;
    let closing: ReturnType<typeof setTimeout> | undefined;
    let audioEndFailure: Extract<VoiceAudioEndReceipt, { ok: false }> | undefined;
    let turnText = "", turnTextTruncated = false, hasOutputTranscript = false;
    function resetTurnText() {
      turnText = "";
      turnTextTruncated = false;
      hasOutputTranscript = false;
    }
    function bufferVisibleText(text: string) {
      if (hasOutputTranscript || turnTextTruncated) return;
      if (text.length <= MAX_TURN_TEXT - turnText.length) { turnText += text; return; }
      let prefix = text.slice(0, MAX_TURN_TEXT - turnText.length);
      const tail = prefix.charCodeAt(prefix.length - 1);
      if (tail >= 0xd800 && tail <= 0xdbff) prefix = prefix.slice(0, -1);
      turnText += prefix;
      turnTextTruncated = true;
    }
    function finish(message: string, error = new Error(message), code?: Parameters<VoiceEventsLike["onClose"]>[1]) {
      if (closed) return;
      closed = true;
      resetTurnText();
      clearTimeout(closing);
      for (const id of calls.keys()) cancel(id);
      startSignal.removeEventListener("abort", abortStart);
      o.signal.removeEventListener("abort", abortActive);
      try { socket.close(); } catch { /* already closed */ }
      if (!ready) { cancelReservation(); reject(error); }
      else if (code) o.events.onClose(message, code);
      else o.events.onClose(message);
    }
    function finishCause(code: LiveCloseCause) {
      finish(voiceDisconnectNotice(undefined, code), undefined, code);
    }
    function abortStart() { finish(CLOSED, startSignal.reason); }
    function abortActive() { finish(CLOSED, o.signal.reason); }
    function queueFrame(value: string | Uint8Array, closeOnFailure = true): "queued" | "not_sent" | "delivery_unknown" {
      if (closed || closing || socket.readyState !== 1) return "not_sent";
      const bytes = typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
      if (bytes > maxMessage || socket.bufferedAmount > maxMessage - bytes) {
        if (closeOnFailure) {
          const message = "AiMagic Live connection could not keep up. Start voice again to reconnect.";
          finish(message, new Error(message), "backpressure");
        }
        return "not_sent";
      }
      try { socket.send(typeof value === "string" ? value : Uint8Array.from(value)); return "queued"; }
      catch { if (closeOnFailure) finish(CLOSED); return "delivery_unknown"; }
    }
    const send = (value: string | Uint8Array) => queueFrame(value) === "queued";
    const connection: VoiceSessionLike = {
      sendAudio(pcm) {
        if (!ready || audioEndFailure || pcm.byteLength < 2 || pcm.byteLength % 2) return false;
        for (let off = 0; off < pcm.byteLength; off += packetBytes) {
          if (!send(pcm.subarray(off, off + packetBytes))) return false;
          hasAudio = true;
        }
        return true;
      },
      endAudio() {
        if (audioEndFailure) return audioEndFailure;
        if (!ready || closed || closing) return { ok: false, code: "not_sent" };
        if (!hasAudio) return { ok: true, state: "no_audio" };
        const state = queueFrame(JSON.stringify({ type: "audio_end" }), false);
        if (state !== "queued") return (audioEndFailure = { ok: false, code: state });
        hasAudio = false;
        return { ok: true, state };
      },
      sendText(text) {
        const frame = JSON.stringify({ type: "text", text });
        if (Buffer.byteLength(frame) > maxMessage) return { ok: false, code: "too_large" };
        if (!ready || audioEndFailure || !send(frame)) return { ok: false, code: "unavailable" };
        return { ok: true };
      },
      close() { finish("closed"); },
      closeGracefully() {
        if (closed || closing) return;
        if (!ready || !send(JSON.stringify({ type: "close" }))) { finish("closed"); return; }
        resetTurnText();
        for (const id of calls.keys()) cancel(id);
        // Older gateways may not send a terminal control frame; never hold the socket indefinitely.
        closing = setTimeout(() => finish("closed"), LIVE_STOP_SETTLE_MS);
        closing.unref?.();
      },
    };
    startSignal.addEventListener("abort", abortStart, { once: true });
    o.signal.addEventListener("abort", abortActive, { once: true });
    if (startSignal.aborted) { abortStart(); return; }

    socket.addEventListener("open", () => {
      if (closed) return;
      if (socket.protocol !== SUBPROTOCOL) { finish("AiMagic Live did not confirm the expected protocol."); return; }
      if (helloSent) return;
      helloSent = true;
      send(helloFrame);
    });
    socket.addEventListener("close", (event) => {
      const { code, wasClean } = event as CloseEvent;
      if (closing) { finish("closed"); return; }
      if (ready && wasClean && code === 1000 && !limitAnnounced) { finishCause("completed"); return; }
      if (ready && wasClean && code === 4409) { finishCause("session_limit"); return; }
      const cause = socketCauses.get(code);
      if (cause) finishCause(cause);
      else if (limitAnnounced) finishCause("limit_unconfirmed");
      else finish(CLOSED);
    });
    socket.addEventListener("error", () => limitAnnounced && !closing ? finishCause("limit_unconfirmed") : finish(CLOSED));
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
        const deadline = typeof frame.expires_at === "string" ? Date.parse(frame.expires_at) : NaN;
        if (Number.isFinite(deadline)) o.events.onSessionDeadline?.(new Date(deadline).toISOString());
        return;
      }
      if (frame?.type === "warning" && frame.code === "PROVIDER_GOING_AWAY") {
        if (ready && !closing && !warnedProviderGoAway) {
          warnedProviderGoAway = true;
          o.events.onProviderGoingAway?.();
        }
        return;
      }
      if (frame?.type === "warning" && frame.code === "DRAINING") {
        if (ready && !closing && !warnedDraining) { warnedDraining = true; o.events.onDraining?.(); }
        return;
      }
      if (frame?.type === "closing" || frame?.type === "error") {
        if (closing) return;
        const cause = typeof frame.code === "string" ? frameCauses.get(frame.code) : undefined;
        // The clean WebSocket close is required before bounded playback drain for a session limit.
        if (frame.type === "closing" && cause === "limit_unconfirmed") { limitAnnounced = true; return; }
        if (cause) finishCause(cause);
        else finish(CLOSED);
        return;
      }
      if (!ready || closing) return;
      if (frame?.type === "auth_expiring") {
        const expires = typeof frame.expires_at === "string" ? Date.parse(frame.expires_at) : NaN;
        if (Number.isFinite(expires) && Number.isSafeInteger(frame.grace_ms) && frame.grace_ms >= 0) {
          o.events.onAuthExpiring?.({ expiresAt: new Date(expires).toISOString(), graceMs: frame.grace_ms });
        }
        return;
      }
      if (frame?.type === "text" && typeof frame.text === "string" &&
          Object.keys(frame).every(key => key === "type" || key === "text")) {
        // The relay emits this exact shape only for visible model parts.
        bufferVisibleText(frame.text);
        return;
      }
      if (frame?.type === "interrupted") {
        resetTurnText();
        o.events.onInterrupted();
      }
      if (frame?.type === "turn_complete") {
        // Output transcripts remain canonical when both representations arrive.
        const visible = hasOutputTranscript ? "" : turnText.trim();
        const truncated = turnTextTruncated && !hasOutputTranscript;
        resetTurnText();
        if (visible || truncated)
          o.events.onText(visible + (truncated ? "\n\n[Additional Live Voice text was not shown.]" : ""), "model");
        o.events.onTurnComplete?.();
      }
      if (frame?.type === "transcript" && (frame.role === "input" || frame.role === "output") && typeof frame.text === "string") {
        const role = frame.role === "input" ? "user" : "model";
        if (frame.final === false) o.events.onCaption?.(frame.text, role);
        else if (frame.final === true && !frame.text.trim()) o.events.onCaption?.("", role);
        else if (frame.text.trim()) {
          if (role === "model") {
            hasOutputTranscript = true;
            turnText = "";
            turnTextTruncated = false;
          }
          o.events.onText(frame.text, role);
        }
      }
      if (frame?.type === "tool_call" && frame.name === "maya_chat") void handleChat(frame.call_id, frame.args);
      if (frame?.type === "tool_cancel" && Array.isArray(frame.call_ids)) {
        for (const id of frame.call_ids) cancel(id);
      }
    });
  });
}
