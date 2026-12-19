import { randomUUID } from "node:crypto";
import { assertProviderCalls, isRejectedProviderFinish, MALFORMED_FUNCTION_CALL, MalformedFunctionCallError, MALFORMED_RESPONSE, MalformedResponseError, registerSecret, supportRequestId, type GenerateRequest, type Message, type ModelProvider, type Part, type StreamDelta } from "@coatcard/core";

import { gatewayFetch, normalizeBaseUrl } from "./gateway-policy.mjs";
export { DEFAULT_AIMAGIC_BASE_URL, normalizeBaseUrl, gatewayRequestInit, gatewayFetch } from "./gateway-policy.mjs";

import { MAX_SYSTEM_INSTRUCTION_CHARS } from "@coatcard/core";
import { supportsFunctions } from "./capabilities.js";

export interface AiMagicQuota {
  plan: string;
  used_today: number;
  limit: number | null;
  remaining: number | null;
  reset_in_seconds: number | null;
  plan_details?: Record<string, unknown> | null;
}

export interface AiMagicUser {
  email: string;
  role: string;
  plan?: string;
  status?: string;
  limits?: {
    max_requests_per_min?: number | null;
    max_requests_per_day?: number | null;
  };
}

export class AiMagicError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;
  readonly limit?: number;
  readonly requestId?: string;

  constructor(
    message: string,
    opts: { status: number; code?: string; retryAfterMs?: number; limit?: number; requestId?: string },
  ) {
    super(message);
    this.name = "AiMagicError";
    this.status = opts.status;
    this.code = opts.code ?? `HTTP_${opts.status}`;
    this.retryAfterMs = opts.retryAfterMs;
    this.limit = opts.limit;
    this.requestId = opts.requestId;
  }
}


const LEGACY_STOP_DRAIN_MS = 350;
export const AIMAGIC_GENERATION_LIMITS = { systemChars: 8192, historyItems: 200, bodyBytes: 20 * 1024 * 1024 } as const;

const generationRejectionMessages = {
  REQUEST_SYSTEM_TOO_LONG: "The assistant instructions exceed the AiMagic request limit.",
  REQUEST_HISTORY_TOO_LONG: "The conversation exceeds the AiMagic history limit.",
  REQUEST_TOO_LARGE: "The request exceeds the AiMagic size limit.",
  REQUEST_EMPTY: "The AiMagic request had no message content.",
  REQUEST_INVALID: "AiMagic rejected the request.",
  REQUEST_REJECTED_UPSTREAM: "The model provider rejected the request.",
} as const;
type GenerationRejection = keyof typeof generationRejectionMessages;

export function isAiMagicInputRejection(error: unknown): boolean {
  return error instanceof AiMagicError && Object.hasOwn(generationRejectionMessages, error.code);
}
function generationRejection(code: GenerationRejection, requestId?: string): AiMagicError {
  return new AiMagicError(generationRejectionMessages[code], { status: code === "REQUEST_TOO_LARGE" ? 413 : 400, code, requestId });
}

async function parseErrorResponse(res: Response, streamHeaderId?: string, generation = false): Promise<AiMagicError | MalformedFunctionCallError | MalformedResponseError> {
  let body: any = null;
  try {
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("application/json")) body = await res.json();
    else {
      const txt = await res.text();
      try { body = JSON.parse(txt); } catch { body = { error: txt.slice(0, 300) }; }
    }
  } catch {
    body = null;
  }
  const code = typeof body?.code === "string" ? body.code : `HTTP_${res.status}`;
  const msg = typeof body?.error === "string" && body.error.trim()
    ? body.error.trim()
    : res.status === 401
      ? "Session expired. Please sign in to AiMagic again."
      : res.status === 429
        ? "AiMagic rate or daily quota limit exceeded."
        : `AiMagic backend error (HTTP ${res.status}).`;
  const resetSec = Number(body?.reset_in_seconds);
  const retryAfterMs = Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : undefined;
  const limit = Number.isFinite(Number(body?.limit)) ? Number(body.limit) : undefined;
  const rawId = streamHeaderId ?? (typeof body?.request_id === "string" ? body.request_id : undefined);
  const requestId = generation ? supportRequestId(rawId) : rawId;
  // Use only known structural evidence; Fastify/provider error text can contain submitted fields.
  if (generation && (res.status === 400 || res.status === 413) && code !== MALFORMED_FUNCTION_CALL && code !== MALFORMED_RESPONSE) {
    if (res.status === 400 && (code === "400" || code === "REQUEST_REJECTED_UPSTREAM")) return generationRejection("REQUEST_REJECTED_UPSTREAM", requestId);
    if (res.status === 413 || code === "FST_ERR_CTP_BODY_TOO_LARGE") return generationRejection("REQUEST_TOO_LARGE", requestId);
    if (code === "INVALID_MODEL") return new AiMagicError("The selected model is not supported.", { status: 400, code, requestId });
    if (code === "FST_ERR_VALIDATION" && typeof body?.message === "string") {
      if (/^body\/systemInstruction\s+must NOT have more than 8192 characters\b/.test(body.message)) return generationRejection("REQUEST_SYSTEM_TOO_LONG", requestId);
      if (/^body\/history\s+must NOT have more than 200 items\b/.test(body.message)) return generationRejection("REQUEST_HISTORY_TOO_LONG", requestId);
    }
    return generationRejection("REQUEST_INVALID", requestId);
  }
  if (code === MALFORMED_RESPONSE) return new MalformedResponseError(usageOf(body?.usageMetadata), requestId);
  if (code === MALFORMED_FUNCTION_CALL) return new MalformedFunctionCallError(usageOf(body?.usageMetadata), requestId);
  return new AiMagicError(msg, { status: res.status, code, retryAfterMs, limit, requestId });
}

async function jsonRequest<T>(
  path: string,
  opts: {
    method?: "GET" | "POST" | "PATCH";
    token?: string;
    baseUrl?: string;
    body?: unknown;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    onRequestId?: (requestId?: string) => void;
    generationBody?: string;
  } = {},
): Promise<T> {
  if (opts.token) registerSecret(opts.token);
  const f = opts.fetchImpl ?? fetch;
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const body = opts.generationBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await gatewayFetch(baseUrl, path, {
      method: opts.method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      body,
      signal: opts.signal,
    }, f);
  } catch (err) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? err;
    throw new AiMagicError("Could not reach AiMagic backend. Check your internet connection.", {
      status: 0,
      code: "NETWORK_ERROR",
    });
  }
  const requestId = opts.onRequestId ? supportRequestId(res.headers.get("x-request-id")) : undefined;
  opts.onRequestId?.(requestId);
  if (!res.ok) throw await parseErrorResponse(res, requestId, opts.generationBody !== undefined);
  return (await res.json()) as T;
}

// ── Auth & Account Endpoints ─────────────────────────────────────────────────

export function requestOtp(opts: { email: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<{ message: string; isNewUser?: boolean }>("/auth/login", {
    method: "POST",
    baseUrl: opts.baseUrl,
    body: { email: opts.email.trim() },
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function verifyOtp(opts: {
  email: string;
  otp: string;
  referralCode?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}) {
  const body: Record<string, string> = { email: opts.email.trim(), otp: opts.otp.trim() };
  if (opts.referralCode?.trim()) body.referralCode = opts.referralCode.trim();
  return jsonRequest<{ token: string; message: string }>("/auth/verify", {
    method: "POST",
    baseUrl: opts.baseUrl,
    body,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function logoutSession(opts: { token: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<{ message: string }>("/auth/logout", {
    method: "POST",
    token: opts.token,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function getMe(opts: { token: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<{ email: string; role: string }>("/auth/me", {
    method: "GET",
    token: opts.token,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function getUserProfile(opts: { token: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<AiMagicUser>("/v1/users/me", {
    method: "GET",
    token: opts.token,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function getQuota(opts: { token: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<AiMagicQuota>("/v1/quota", {
    method: "GET",
    token: opts.token,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export function getAvailableModels(opts: { token: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<{ models: string[] }>("/v1/models/available", {
    method: "GET",
    token: opts.token,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export async function checkAiMagicToken(token: string, baseUrl?: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<AiMagicQuota> {
  return getQuota({ token, baseUrl, signal, fetchImpl });
}

// ── Payload Conversion (Coatcard Message <-> AiMagicBackend /v1/generate*) ──

// Only replies parsed by this adapter may carry native metadata into another gateway request.
const trustedNativeReplies = new WeakMap<object, { model: string; parts: Record<string, unknown>[] }>();
const actualAiMagicModels = new WeakMap<Message, string>();
export const receivedAiMagicModel = (reply: Message): string | undefined => actualAiMagicModels.get(reply) ??
  (reply.raw && typeof reply.raw === "object" ? trustedNativeReplies.get(reply.raw)?.model : undefined);

function messageToParts(m: Message, requestedModel?: string): any[] {
  const native = m.raw && typeof m.raw === "object" ? trustedNativeReplies.get(m.raw) : undefined;
  if (m.role === "model" && requestedModel && requestedModel !== "auto" && native?.model === requestedModel) {
    return native.parts;
  }
  let signed = false;
  return m.parts.map((p) =>
    p.type === "text"
      ? { text: p.text }
      : p.type === "image"
        ? p.data
          ? { inlineData: { mimeType: p.mime, data: p.data } }
          : { text: `[image: ${p.name ?? "image"}, omitted]` }
        : p.type === "call"
          ? {
              functionCall: { id: p.id, name: p.name, args: p.args },
              ...(signed ? {} : ((signed = true), { thoughtSignature: "skip_thought_signature_validator" })),
            }
          : {
              functionResponse: {
                id: p.id,
                name: p.name,
                response: p.isError ? { error: p.output } : { output: p.output },
              },
            },
  );
}

function buildBackendPayload(req: GenerateRequest, model?: string): string {
  const history: Array<{ role: "user" | "model" | "function"; parts: any[] }> = [];

  // Only the prompt builder knows which sections are safe to omit. AJV counts Unicode code points.
  const sys = (req.system ?? "").trim();
  if (sys.length > AIMAGIC_GENERATION_LIMITS.systemChars && Array.from(sys).length > AIMAGIC_GENERATION_LIMITS.systemChars) {
    throw generationRejection("REQUEST_SYSTEM_TOO_LONG");
  }
  const systemInstruction = sys.length > 0 ? sys : undefined;

  const msgs = req.messages ?? [];
  let lastParts: any[] = [{ text: "Continue." }];
  if (msgs.length > 0) {
    const last = msgs[msgs.length - 1]!;
    if (last.role === "user") {
      for (let i = 0; i < msgs.length - 1; i++) {
        const m = msgs[i]!;
        history.push({ role: m.role, parts: messageToParts(m, model) });
      }
      lastParts = messageToParts(last, model);
    } else {
      for (const m of msgs) {
        history.push({ role: m.role, parts: messageToParts(m, model) });
      }
    }
  }

  if (!lastParts.length) throw generationRejection("REQUEST_EMPTY");
  if (history.length > AIMAGIC_GENERATION_LIMITS.historyItems) throw generationRejection("REQUEST_HISTORY_TOO_LONG");
  const body: Record<string, unknown> = {
    parts: lastParts,
  };
  if (history.length > 0) body.history = history;
  if (systemInstruction) body.systemInstruction = systemInstruction;
  if (model && model !== "auto") body.model = model;
  if (req.thinking === true) body.thinkingBudget = 8192;
  else if (req.thinking === false) body.thinkingBudget = 0;
  if (req.requiredTool !== undefined) {
    if (req.tools.length !== 1 || req.tools[0]?.name !== req.requiredTool) throw generationRejection("REQUEST_INVALID");
    body.toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [req.requiredTool] } };
  }
  if (req.tools?.length) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parametersJsonSchema: t.parameters,
        })),
      },
    ];
  }
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, "utf8") > AIMAGIC_GENERATION_LIMITS.bodyBytes) throw generationRejection("REQUEST_TOO_LARGE");
  return serialized;
}

const tokenCounter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;

const usageOf = (u: any): Message["usage"] | undefined => {
  if (!u) return undefined;
  const output = tokenCounter(u.candidatesTokenCount) ? u.candidatesTokenCount : u.responseTokenCount;
  return {
    ...(tokenCounter(u.promptTokenCount) ? { inputTokens: u.promptTokenCount } : {}),
    ...(tokenCounter(output) ? { outputTokens: output } : {}),
    ...(tokenCounter(u.thoughtsTokenCount) ? { thoughtTokens: u.thoughtsTokenCount } : {}),
    ...(tokenCounter(u.cachedContentTokenCount) ? { cachedTokens: u.cachedContentTokenCount } : {}),
  };
};

const reportedModel = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9._:\/-]{1,160}$/.test(value) ? value : undefined;
const providerFinish = (value: unknown) =>
  typeof value === "string" && /^[A-Z0-9_:]{1,80}$/.test(value) && value !== "FINISH_REASON_UNSPECIFIED" ? value : undefined;

function partsToMessage(input: unknown[], finishReason?: string, usageMetadata?: any, model?: string): Message {
  const parts: Part[] = [];
  const native: Record<string, unknown>[] = [];
  let thoughts = "", portableOnly = false;
  for (const part of input) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, any>;
    if (p.thought) {
      if (typeof p.text === "string") thoughts += p.text;
      continue;
    }
    const thoughtSignature = typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0 &&
      p.thoughtSignature.length <= 65_536 ? { thoughtSignature: p.thoughtSignature } : {};
    if (Object.hasOwn(p, "functionCall")) {
      const call = p.functionCall;
      // Optional IDs and args preserve legacy no-argument tools; explicit nonobjects still fail validation.
      // A synthetic ID is for portable call/result correlation, not for changing a signed native part.
      if (call?.id == null) portableOnly = true;
      const id = call?.id ?? `call_${randomUUID()}`;
      const name = call?.name ?? "";
      const args = (call?.args === undefined ? {} : call.args) as Record<string, unknown>;
      parts.push({ type: "call", id, name, args });
      native.push({ functionCall: { id, name, args }, ...thoughtSignature });
    } else if (typeof p.text === "string" && p.text.length) {
      const last = parts.at(-1);
      if (last?.type === "text") last.text += p.text;
      else parts.push({ type: "text", text: p.text });
      // Keep provider part boundaries; display text can coalesce but opaque signatures cannot.
      native.push({ text: p.text, ...thoughtSignature });
    }
  }
  const usage = usageOf(usageMetadata);
  const raw = model && native.length && !portableOnly ? { provider: "aimagic", model, parts: native } : undefined;
  if (raw) trustedNativeReplies.set(raw, { model: raw.model, parts: structuredClone(native) });
  return {
    role: "model",
    parts,
    ...(raw ? { raw } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(thoughts ? { thoughts } : {}),
    ...(usage && Object.keys(usage).length ? { usage } : {}),
  };
}

// ── AiMagic ModelProvider ────────────────────────────────────────────────────

export interface AiMagicModelOptions {
  verifyTools?: boolean;
  token: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

export function aimagicModel(opts: AiMagicModelOptions): ModelProvider {
  function verify(req: GenerateRequest, served?: string) {
    if (opts.verifyTools && req.tools.length && (!served || !supportsFunctions(served))) {
      throw new AiMagicError("The gateway did not identify a supported function-calling model.", { status: 400, code: "UNVERIFIED_TOOL_MODEL" });
    }
  }
  function requestModel(req: GenerateRequest) {
    if (opts.model || !req.tools.length) return opts.model;
    const last = req.messages.findLast(m => m.role === "model");
    if (!last?.parts.some(p => p.type === "call") || !last.raw || typeof last.raw !== "object") return;
    const model = trustedNativeReplies.get(last.raw)?.model;
    return model && supportsFunctions(model) ? model : undefined;
  }
  registerSecret(opts.token);
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const f = opts.fetchImpl ?? fetch;

  return {
    async generate(req) {
      req.signal?.throwIfAborted();
      const payload = buildBackendPayload(req, requestModel(req));
      let requestId: string | undefined;
      const data = await jsonRequest<{
        text?: string;
        functionCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }> | null;
        finishReason?: string;
        /** Additive native parts from newer gateways. */
        parts?: unknown[];
        model?: string;
        request_id?: string;
        usageMetadata?: any;
      }>("/v1/generate", {
        method: "POST",
        token: opts.token,
        baseUrl,
        generationBody: payload,
        signal: req.signal,
        fetchImpl: f,
        onRequestId: id => { requestId = id; },
      });
      if (providerFinish(data.finishReason) === MALFORMED_RESPONSE) throw new MalformedResponseError(usageOf(data.usageMetadata), requestId ?? data.request_id);
      verify(req, reportedModel(data.model));
      const hasNative = Array.isArray(data.parts) && data.parts.length > 0;
      const rawParts: unknown[] = hasNative ? data.parts! : [
        ...(typeof data.text === "string" && data.text ? [{ text: data.text }] : []),
        ...(Array.isArray(data.functionCalls) ? data.functionCalls.map(functionCall => ({ functionCall })) : []),
      ];
      const invalidCallsField = !hasNative && data.functionCalls != null && !Array.isArray(data.functionCalls);
      const reply = partsToMessage(rawParts, invalidCallsField ? MALFORMED_FUNCTION_CALL : providerFinish(data.finishReason),
        data.usageMetadata, hasNative ? reportedModel(data.model) : undefined);
      assertProviderCalls(reply, requestId ?? data.request_id);
      const actual = reportedModel(data.model);
      if (actual) actualAiMagicModels.set(reply, actual);
      req.onFirstChunk?.();
      return reply;
    },

    async stream(req, onDelta: (d: StreamDelta) => void) {
      req.signal?.throwIfAborted();
      const payload = buildBackendPayload(req, requestModel(req));
      let res: Response;
      try {
        res = await gatewayFetch(baseUrl, "/v1/generate/stream", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${opts.token}`,
          },
          body: payload,
          signal: req.signal,
        }, f);
      } catch (err) {
        if (req.signal?.aborted) throw req.signal.reason ?? err;
        throw new AiMagicError("Could not reach AiMagic backend. Check your internet connection.", {
          status: 0,
          code: "NETWORK_ERROR",
        });
      }

      req.signal?.throwIfAborted();
      const requestId = supportRequestId(res.headers.get("x-request-id"));
      const servedModel = reportedModel(res.headers.get("x-model-used"));
      if (!res.ok) {
        const error = await parseErrorResponse(res, requestId, true);
        req.signal?.throwIfAborted();
        throw error;
      }
      try { verify(req, servedModel); } catch (error) {
        await res.body?.cancel().catch(() => {});
        throw error;
      }
      const reader = res.body?.getReader();
      if (!reader) {
        throw new AiMagicError("AiMagic stream returned an empty body.", { status: 502, code: "EMPTY_STREAM", requestId });
      }

      let cancelStarted = false;
      const cancelReader = () => {
        if (cancelStarted) return;
        cancelStarted = true;
        void reader.cancel().catch(() => {});
      };
      req.signal?.addEventListener("abort", cancelReader, { once: true });
      const decoder = new TextDecoder();
      let buf = "";
      let eventData: string[] = [];
      let sawVisibleOutput = false;
      let emittedOutput = false;
      let stopDeadline: number | undefined;
      let receivedDone = false;
      const acc: any[] = [];
      let reason: string | undefined;
      let usage: NonNullable<Message["usage"]> = {};

      const dispatch = () => {
        const dataStr = eventData.join("\n").trim();
        eventData = [];
        if (dataStr === "[DONE]") { receivedDone = true; return; }
        if (!dataStr) return;
        let chunk: any;
        try { chunk = JSON.parse(dataStr); } catch { return; }
        if (chunk?.usageMetadata) {
          for (const [key, value] of Object.entries(usageOf(chunk.usageMetadata) ?? {}) as Array<[keyof typeof usage, number]>) {
            if (Number.isFinite(value) && value >= 0) usage[key] = value;
          }
        }
        const candidateFinish = providerFinish(chunk?.candidates?.[0]?.finishReason);
        if (chunk?.code === MALFORMED_RESPONSE || candidateFinish === MALFORMED_RESPONSE) {
          throw new MalformedResponseError(Object.keys(usage).length ? usage : undefined, requestId);
        }
        if (chunk?.error && chunk.code !== MALFORMED_FUNCTION_CALL) {
          const idle = chunk.code === "STREAM_IDLE_TIMEOUT";
          throw new AiMagicError(idle ? "AiMagic stopped responding before the reply finished." : "AiMagic could not complete the streamed reply.", {
            status: 502, code: idle ? "STREAM_IDLE_TIMEOUT" : "STREAM_ERROR", requestId,
          });
        }
        const block = providerFinish(chunk?.promptFeedback?.blockReason);
        reason = chunk?.code === MALFORMED_FUNCTION_CALL || candidateFinish === MALFORMED_FUNCTION_CALL ? MALFORMED_FUNCTION_CALL
          : block && block !== "BLOCK_REASON_UNSPECIFIED" ? `BLOCKED:${block}`
          : candidateFinish ?? reason;
        if (reason === MALFORMED_FUNCTION_CALL) {
          throw new MalformedFunctionCallError(Object.keys(usage).length ? usage : undefined, requestId);
        }
        if (isRejectedProviderFinish(reason)) {
          // Honor the explicit rejection, not possible later frames or visible parts in the rejected frame.
          receivedDone = true;
          return;
        }
        if (reason === "STOP" && stopDeadline === undefined) stopDeadline = performance.now() + LEGACY_STOP_DRAIN_MS;
        for (const p of chunk?.candidates?.[0]?.content?.parts ?? []) {
          req.signal?.throwIfAborted();
          if (!p || typeof p !== "object") continue;
          acc.push(p);
          if (!p.thought && ((typeof p.text === "string" && p.text.trim().length > 0) || p.functionCall)) sawVisibleOutput = true;
          if (typeof p.text === "string" && p.text.length) {
            if (!emittedOutput) {
              emittedOutput = true;
              req.onFirstChunk?.();
              req.signal?.throwIfAborted();
            }
            onDelta({ type: p.thought ? "thought" : "text", text: p.text });
          }
        }
      };

      const processLine = (line: string) => {
        req.signal?.throwIfAborted();
        if (line === "") { dispatch(); return; }
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        if (field !== "data") return;
        const value = colon < 0 ? "" : line.slice(colon + 1);
        eventData.push(value.startsWith(" ") ? value.slice(1) : value);
      };

      const consume = (eof = false) => {
        // Keep a trailing CR until we know if the next chunk starts with LF.
        const lines = /\r\n|\n|\r/g;
        let start = 0;
        for (let m; !receivedDone && (m = lines.exec(buf));) {
          if (!eof && m[0] === "\r" && lines.lastIndex === buf.length) break;
          processLine(buf.slice(start, m.index));
          start = lines.lastIndex;
        }
        buf = buf.slice(start);
        if (eof && !receivedDone) {
          if (buf) processLine(buf);
          // Preserve the legacy endpoint's EOF handling of a final unterminated frame.
          dispatch();
        }
      };

      const readOrFinishAfterStop = async () => {
        if (stopDeadline === undefined) return await reader.read();
        const remaining = stopDeadline - performance.now();
        if (remaining <= 0) return null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([reader.read(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining); })]);
        } finally { clearTimeout(timer); }
      };

      try {
        while (!receivedDone) {
          req.signal?.throwIfAborted();
          const next = await readOrFinishAfterStop();
          req.signal?.throwIfAborted();
          if (!next) { cancelReader(); break; }
          const { done, value } = next;
          buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
          consume(done);
          if (done) break;
        }
        req.signal?.throwIfAborted();
        if (receivedDone) cancelReader();
        // Legacy app SSE forwards Gemini frames without necessarily sending [DONE].
        // Do not return partial text or tool calls on an otherwise clean TCP EOF.
        if (!reason && !receivedDone) {
          throw new AiMagicError("AiMagic response ended before completion. Try again.", { status: 502, code: "INCOMPLETE_STREAM", requestId });
        }
        if ((!reason || reason === "STOP") && !sawVisibleOutput) {
          throw new AiMagicError("AiMagic completed without returning a reply. Try again if you want to repeat the request.", { status: 502, code: "EMPTY_STREAM_OUTPUT", requestId });
        }
      } catch (error) {
        cancelReader();
        if (req.signal?.aborted) throw req.signal.reason ?? error;
        if (!(error instanceof MalformedFunctionCallError) && !(error instanceof MalformedResponseError) && Object.keys(usage).length && req.onInterruptedUsage) {
          try { req.onInterruptedUsage({ ...usage }); } catch { /* accounting observers cannot change provider failure */ }
        }
        if (error instanceof AiMagicError || error instanceof MalformedFunctionCallError || error instanceof MalformedResponseError) throw error;
        throw new AiMagicError("Could not finish the AiMagic response. Check your internet connection.", {
          status: 0, code: "NETWORK_ERROR", requestId,
        });
      } finally {
        req.signal?.removeEventListener("abort", cancelReader);
        reader.releaseLock();
      }

      const result = partsToMessage(acc, reason, undefined, servedModel);
      const reply = Object.keys(usage).length ? { ...result, usage } : result;
      assertProviderCalls(reply, requestId);
      if (servedModel) actualAiMagicModels.set(reply, servedModel);
      return reply;
    },
  };
}
