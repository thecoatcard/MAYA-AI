import { MAX_HISTORY_MESSAGES, MAX_SYSTEM_INSTRUCTION_CHARS, redactSecrets, registerSecret, type GenerateRequest, type Message, type ModelProvider, type Part, type StreamDelta } from "@coatcard/core";

export const DEFAULT_AIMAGIC_BASE_URL = "https://aimagicbackend.onrender.com";

const LEGACY_SYSTEM_LIMIT = 8192;

export function normalizeBaseUrl(url?: string): string {
  const raw = (url ?? "").trim() || DEFAULT_AIMAGIC_BASE_URL;
  return raw.replace(/\/+$/, "");
}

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
  readonly reason?: "session_superseded";

  constructor(
    message: string,
    opts: { status: number; code?: string; retryAfterMs?: number; limit?: number; requestId?: string; reason?: "session_superseded" },
  ) {
    super(message);
    this.name = "AiMagicError";
    this.status = opts.status;
    this.code = opts.code ?? `HTTP_${opts.status}`;
    this.retryAfterMs = opts.retryAfterMs;
    this.limit = opts.limit;
    this.requestId = opts.requestId;
    this.reason = opts.reason;
  }
}

class LegacySystemLimitError extends AiMagicError {}

function retryDelay(value?: string | null): number | undefined {
  if (!value) return;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

const errorMessages = new Map([
  ["OTP_INVALID", "The verification code is invalid or expired."],
  ["EMAIL_ERROR", "AiMagic could not send the verification email."],
  ["NOT_WHITELISTED", "This email address is not authorized for AiMagic."],
  ["REGISTRATION_DISABLED", "New sign-ins are temporarily disabled."],
  ["ACCOUNT_BLOCKED", "This AiMagic account is blocked."],
  ["SESSION_SUPERSEDED", "This session ended or was replaced. Sign in to AiMagic again."],
  ["SERVICE_STARTING", "AiMagic is starting. Try again shortly."],
  ["INVALID_MODEL", "The selected model is not supported."],
  ["DAILY_LIMIT_EXCEEDED", "Daily AiMagic quota reached."],
  ["MAINTENANCE_MODE", "AiMagic is undergoing maintenance."],
  ["GENERATION_DISABLED", "AiMagic generation is temporarily disabled."],
  ["DEADLINE_EXCEEDED", "The AiMagic request timed out."],
  ["STREAM_IDLE_TIMEOUT", "The AiMagic stream timed out."],
]);

// Upstream diagnostics may contain credentials, prompt data or HTML. Only forward structured identifiers.
function backendError(status: number, body: any, headers?: Headers): AiMagicError {
  if (status === 400 && body?.code === "FST_ERR_VALIDATION" &&
      body.message === "body/systemInstruction must NOT have more than 8192 characters") {
    return new LegacySystemLimitError("This AiMagic server accepts shorter instructions.", { status, code: body.code });
  }
  const raw = body?.code ?? body?.error?.status;
  const code = typeof raw === "string" && /^[A-Z0-9_]{1,64}$/.test(raw) && redactSecrets(raw) === raw ? raw : `HTTP_${status}`;
  const reason = status === 401 && body?.error === "session_superseded" ? "session_superseded" : undefined;
  const msg = errorMessages.get(reason ? "SESSION_SUPERSEDED" : code) ?? (status === 401 ? "Session expired. Please sign in to AiMagic again."
    : status === 429 ? "AiMagic rate limit reached." : `AiMagic backend error (HTTP ${status}).`);
  const reset = Number(body?.reset_in_seconds);
  const retryAfterMs = Number.isFinite(reset) && reset > 0 ? reset * 1000 : retryDelay(headers?.get("retry-after"));
  const limit = Number.isFinite(body?.limit) ? body.limit : undefined;
  const id = body?.request_id ?? headers?.get("x-request-id");
  const requestId = typeof id === "string" && /^[\w-]{1,128}$/.test(id) && redactSecrets(id) === id ? id : undefined;
  return new AiMagicError(msg, { status, code, reason, retryAfterMs, limit, requestId });
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  token?: string;
  baseUrl?: string;
  body?: unknown;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function deadline(signal: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function sendRequest(path: string, opts: RequestOptions, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted();
  if (opts.token) registerSecret(opts.token);
  const f = opts.fetchImpl ?? fetch;
  const url = `${normalizeBaseUrl(opts.baseUrl)}${path}`;
  const headers: Record<string, string> = { Accept: path.endsWith("/stream") ? "text/event-stream" : "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await f(url, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new AiMagicError("Network error. Could not reach AiMagic.", {
      status: 0,
      code: "NETWORK_ERROR",
    });
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    signal.throwIfAborted();
    throw backendError(res.status, body, res.headers);
  }
  return res;
}

function invalidResponse(): AiMagicError {
  return new AiMagicError("AiMagic returned an invalid response.", { status: 502, code: "INVALID_RESPONSE" });
}

async function readJson<T>(res: Response, signal: AbortSignal): Promise<T> {
  const data = await res.json().catch(() => null);
  signal.throwIfAborted();
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidResponse();
  return data as T;
}

async function jsonRequest<T>(path: string, opts: RequestOptions): Promise<T> {
  const signal = deadline(opts.signal, 15_000);
  return readJson<T>(await sendRequest(path, opts, signal), signal);
}

// ── Auth & Account Endpoints ─────────────────────────────────────────────────

export function requestOtp(opts: { email: string; baseUrl?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }) {
  return jsonRequest<{ message: string; isNewUser?: boolean; session_client?: "coatcard" }>("/auth/login", {
    method: "POST",
    baseUrl: opts.baseUrl,
    body: { email: opts.email.trim(), client: "coatcard" },
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
}

export async function verifyOtp(opts: {
  email: string;
  otp: string;
  referralCode?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}) {
  const body: Record<string, string> = { email: opts.email.trim(), otp: opts.otp.trim(), client: "coatcard" };
  if (opts.referralCode?.trim()) body.referralCode = opts.referralCode.trim();
  const result = await jsonRequest<{ token: string; message: string }>("/auth/verify", {
    method: "POST",
    baseUrl: opts.baseUrl,
    body,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  });
  if (typeof result.token !== "string" || !result.token.trim()) throw invalidResponse();
  registerSecret(result.token);
  return result;
}

export interface AiMagicInstallationSession {
  installation_id: string;
  product: "coatcard";
  superseded_installations?: number;
  access_token: string;
  access_expires_in: number;
  refresh_token: string;
  refresh_expires_at: string;
  user: { email: string; role: string; plan?: string };
}

type SessionOptions = Pick<RequestOptions, "baseUrl" | "signal" | "fetchImpl">;
type InstallationPair = SessionOptions & Pick<AiMagicInstallationSession, "installation_id" | "refresh_token">;

function checkedSession(data: AiMagicInstallationSession, expectedId?: string) {
  if (data.product !== "coatcard" || !data.installation_id || typeof data.installation_id !== "string" ||
      (expectedId && expectedId !== data.installation_id) ||
      typeof data.access_token !== "string" || !data.access_token.trim() ||
      typeof data.refresh_token !== "string" || !data.refresh_token.trim() ||
      !Number.isFinite(data.access_expires_in) || data.access_expires_in <= 0 ||
      !Number.isFinite(Date.parse(data.refresh_expires_at)) || typeof data.user?.email !== "string" ||
      typeof data.user.role !== "string") throw invalidResponse();
  registerSecret(data.access_token);
  registerSecret(data.refresh_token);
  return data;
}

/** Explicit opt-in. Registering an installation can supersede an existing sign-in. */
export async function createInstallationSession(opts: SessionOptions & {
  token: string; platform: "windows" | "macos" | "linux" | "android"; version: string;
}) {
  const { token, platform, version, baseUrl, signal, fetchImpl } = opts;
  return checkedSession(await jsonRequest<AiMagicInstallationSession>("/auth/v2/installations/session", {
    token, baseUrl, signal, fetchImpl, body: { product: "coatcard", platform, version },
  }));
}

// A refresh rotates the token. Never retry it, or send it in the bearer header.
function installationRequest<T>(action: "refresh" | "logout", opts: InstallationPair) {
  const { installation_id, refresh_token, baseUrl, signal, fetchImpl } = opts;
  if (!installation_id?.trim() || !refresh_token?.trim()) throw new Error("Installation ID and refresh token are required.");
  registerSecret(refresh_token);
  return jsonRequest<T>(`/auth/v2/installations/${action}`, {
    baseUrl, signal, fetchImpl, body: { installation_id, refresh_token },
  });
}

export async function refreshInstallationSession(opts: InstallationPair) {
  return checkedSession(await installationRequest<AiMagicInstallationSession>("refresh", opts), opts.installation_id);
}

export async function logoutInstallationSession(opts: InstallationPair) {
  const result = await installationRequest<{ logged_out: true }>("logout", opts);
  if (result.logged_out !== true) throw invalidResponse();
  return result;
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

function messageToParts(m: Message): any[] {
  if (m.raw && Array.isArray((m.raw as any).parts) && (m.raw as any).parts.length > 0) {
    return (m.raw as any).parts;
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

function buildBackendPayload(req: GenerateRequest, maxChars: number, model?: string): Record<string, unknown> {
  // Preserve the stable policy prefix. Never move clipped system text into user history.
  const systemInstruction = (req.system ?? "").trim().slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  const msgs = req.messages ?? [];
  const last = msgs.at(-1);
  const previous = last?.role === "user" ? msgs.slice(0, -1) : msgs;
  // The agent compacts complete turns. Direct callers must not silently lose tool results.
  if (previous.length > MAX_HISTORY_MESSAGES) {
    throw new AiMagicError("Compact the conversation before continuing.", { status: 400, code: "HISTORY_TOO_LONG" });
  }
  const history = previous.map(m => ({ role: m.role, parts: messageToParts(m) }));
  const body: Record<string, unknown> = {
    parts: last?.role === "user" ? messageToParts(last) : [{ text: "Continue." }],
  };
  if (history.length > 0) body.history = history;
  if (systemInstruction) body.systemInstruction = systemInstruction;
  if (model && model !== "auto") body.model = model;
  if (req.thinking === true) body.thinkingBudget = 8192;
  else if (req.thinking === false) body.thinkingBudget = 0;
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
  return body;
}

const usageOf = (u: any): Message["usage"] | undefined =>
  u
    ? {
        ...(typeof u.promptTokenCount === "number" ? { inputTokens: u.promptTokenCount } : {}),
        ...(typeof u.candidatesTokenCount === "number" ? { outputTokens: u.candidatesTokenCount } : {}),
        ...(typeof u.thoughtsTokenCount === "number" ? { thoughtTokens: u.thoughtsTokenCount } : {}),
        ...(typeof u.cachedContentTokenCount === "number" ? { cachedTokens: u.cachedContentTokenCount } : {}),
      }
    : undefined;

function validCall(call: any): boolean {
  return typeof call?.name === "string" && !!call.name.trim() &&
    (call.id == null || typeof call.id === "string") &&
    (call.args == null || (typeof call.args === "object" && !Array.isArray(call.args)));
}

function partsToMessage(content: any, finishReason?: string, usageMetadata?: any): Message {
  let n = 0;
  const parts: Part[] = ((content?.parts ?? []) as any[]).flatMap((p): Part[] => {
    if (p.functionCall) {
      return [
        {
          type: "call",
          id: p.functionCall.id ?? `call_${Date.now()}_${n++}`,
          name: p.functionCall.name ?? "",
          args: (p.functionCall.args ?? {}) as Record<string, unknown>,
        },
      ];
    }
    return p.text && !p.thought ? [{ type: "text", text: p.text }] : [];
  });
  const thoughts = ((content?.parts ?? []) as any[])
    .filter((p) => p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const usage = usageOf(usageMetadata);
  return {
    role: "model",
    parts,
    raw: content,
    ...(finishReason ? { finishReason } : {}),
    ...(thoughts ? { thoughts } : {}),
    ...(usage && Object.keys(usage).length ? { usage } : {}),
  };
}

// ── AiMagic ModelProvider ────────────────────────────────────────────────────

export interface AiMagicModelOptions {
  token: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  /** Select 8192 for an older deployment with custom validation errors. */
  systemInstructionMaxChars?: 8192 | 32768;
}

export function aimagicModel(opts: AiMagicModelOptions): ModelProvider {
  registerSecret(opts.token);
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  let maxChars = opts.systemInstructionMaxChars === LEGACY_SYSTEM_LIMIT ? LEGACY_SYSTEM_LIMIT : MAX_SYSTEM_INSTRUCTION_CHARS;
  async function request(req: GenerateRequest, stream: boolean, signal: AbortSignal) {
    const path = stream ? "/v1/generate/stream" : "/v1/generate";
    const body = buildBackendPayload(req, maxChars, opts.model);
    const send = () => sendRequest(path, { token: opts.token, baseUrl, body, fetchImpl: opts.fetchImpl }, signal);
    try {
      return await send();
    } catch (err) {
      // Only Fastify schema rejection is guaranteed to precede quota admission.
      if (!(err instanceof LegacySystemLimitError) || typeof body.systemInstruction !== "string" ||
          body.systemInstruction.length <= LEGACY_SYSTEM_LIMIT) throw err;
      maxChars = LEGACY_SYSTEM_LIMIT;
      body.systemInstruction = body.systemInstruction.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
      return send();
    }
  }

  return {
    async generate(req) {
      const signal = deadline(req.signal, 60_000);
      const data = await readJson<{
        text?: string;
        functionCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }> | null;
        usageMetadata?: any;
      }>(await request(req, false, signal), signal);
      if ((data.text != null && typeof data.text !== "string") ||
          (data.functionCalls != null && (!Array.isArray(data.functionCalls) || !data.functionCalls.every(validCall)))) {
        throw invalidResponse();
      }
      if (!data.text && !data.functionCalls?.length) {
        throw new AiMagicError("AiMagic returned no content.", { status: 502, code: "EMPTY_RESPONSE" });
      }
      req.onFirstChunk?.();
      const rawParts: any[] = [];
      if (data.text) rawParts.push({ text: data.text });
      if (Array.isArray(data.functionCalls)) {
        for (const fc of data.functionCalls) rawParts.push({ functionCall: fc });
      }
      return partsToMessage({ role: "model", parts: rawParts }, "STOP", data.usageMetadata);
    },

    async stream(req, onDelta: (d: StreamDelta) => void) {
      const signal = deadline(req.signal, 90_000);
      const res = await request(req, true, signal);
      const reader = res.body?.getReader();
      if (!reader) {
        throw new AiMagicError("AiMagic stream returned an empty body.", { status: 502, code: "EMPTY_STREAM" });
      }

      const decoder = new TextDecoder();
      let buf = "";
      let started = false;
      let ended = false;
      let eof = false;
      const acc: any[] = [];
      let reason: string | undefined;
      let usage: any;
      const invalidStream = () => new AiMagicError("AiMagic returned invalid stream data.", { status: 502, code: "INVALID_STREAM" });
      const cancel = () => { void reader.cancel().catch(() => {}); };

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) return;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") { ended = true; return; }
        if (!dataStr) return;
        let chunk: any;
        try { chunk = JSON.parse(dataStr); } catch { throw invalidStream(); }
        if (chunk?.error) {
          const status = Number(chunk.status ?? chunk.error.code);
          throw backendError(Number.isInteger(status) && status >= 400 && status < 600 ? status : 502, chunk, res.headers);
        }
        const candidate = chunk?.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        const finish = candidate?.finishReason;
        const block = chunk?.promptFeedback?.blockReason;
        if (!Array.isArray(parts) || [finish, block].some(v => v != null && (typeof v !== "string" || !/^[A-Z0-9_]{1,80}$/.test(v))) ||
            parts.some(p => !p || typeof p !== "object" || (p.text != null && typeof p.text !== "string") ||
                (p.functionCall && !validCall(p.functionCall)))) throw invalidStream();
        if (!started && parts.some(p => p.text || p.functionCall)) {
          req.onFirstChunk?.();
          started = true;
        }
        reason = finish ?? (block ? `BLOCKED:${block}` : reason);
        if (chunk?.usageMetadata) usage = chunk.usageMetadata;
        for (const p of parts) {
          signal.throwIfAborted();
          const last = acc[acc.length - 1];
          if (
            typeof p.text === "string" &&
            !p.functionCall &&
            last &&
            typeof last.text === "string" &&
            !last.functionCall &&
            !!last.thought === !!p.thought
          ) {
            last.text += p.text;
            if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
          } else {
            acc.push({ ...p });
          }
          if (p.text && !p.thought) onDelta({ type: "text", text: p.text });
          else if (p.text && p.thought) onDelta({ type: "thought", text: p.text });
        }
      };

      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        while (!ended) {
          const { done, value } = await reader.read().catch(() => {
            signal.throwIfAborted();
            throw new AiMagicError("AiMagic stream was interrupted.", { status: 502, code: "STREAM_INTERRUPTED" });
          });
          signal.throwIfAborted();
          if (done) { eof = true; break; }
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            processLine(line);
            if (ended) break;
          }
          if (!ended && buf.length > 1_048_576) throw invalidStream();
        }
        buf += decoder.decode();
        if (!ended && buf.trim()) processLine(buf);
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", cancel);
        if (!eof) cancel();
        reader.releaseLock();
      }

      if (!reason && !acc.some(p => p.functionCall || (p.text && !p.thought))) {
        throw new AiMagicError("AiMagic returned no stream content.", { status: 502, code: "EMPTY_STREAM" });
      }
      if (!ended && !reason) {
        throw new AiMagicError("AiMagic stream ended before completion.", { status: 502, code: "STREAM_INTERRUPTED" });
      }
      return partsToMessage({ role: "model", parts: acc }, reason, usage);
    },
  };
}
