import { redactSecrets } from "./redact.js";
import type { Message, Usage } from "./types.js";

export const MALFORMED_FUNCTION_CALL = "MALFORMED_FUNCTION_CALL";
export const MALFORMED_RESPONSE = "MALFORMED_RESPONSE";
export class MalformedResponseError extends Error {
  readonly code = MALFORMED_RESPONSE;
  readonly requestId?: string;
  constructor(readonly usage?: Usage, requestId?: unknown) {
    super("The model returned an unusable response.");
    this.name = "MalformedResponseError";
    this.requestId = supportRequestId(requestId);
  }
}
export function isMalformedResponse(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === MALFORMED_RESPONSE;
}
export class MalformedFunctionCallError extends Error {
  readonly code = MALFORMED_FUNCTION_CALL;
  readonly requestId?: string;
  constructor(readonly usage?: Usage, requestId?: unknown) {
    super("The model returned an invalid tool request. That request was not executed.");
    this.name = "MalformedFunctionCallError";
    this.requestId = supportRequestId(requestId);
  }
}

export function isMalformedFunctionCall(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === MALFORMED_FUNCTION_CALL;
}

/** Check the complete reply before any sibling tool is dispatched. Schema validation still belongs to the tool executor. */
export function assertProviderCalls(message: Message, requestId?: unknown): void {
  const ids = new Set<string>();
  let malformed = message.finishReason === MALFORMED_FUNCTION_CALL;
  for (const p of message.parts) {
    if (p.type !== "call") continue;
    if (typeof p.id !== "string" || !p.id.trim() || ids.has(p.id) || typeof p.name !== "string" || !p.name.trim() ||
        !p.args || typeof p.args !== "object" || Array.isArray(p.args)) malformed = true;
    ids.add(p.id);
  }
  if (malformed) throw new MalformedFunctionCallError(message.usage, requestId);
}

export type ErrorKind = "models_quota" | "models_overloaded" | "models_auth" | "models_unavailable" | "network" | "timeout" | "auth" | "cancelled" | "tool" | "unknown";

/** What a user may see for ANY failure. Never contains stack traces, key values or per-slot dumps. */
export interface UserError {
  kind: ErrorKind;
  title: string;
  message: string;
  hint?: string;
  retryAfterMs?: number;
  retryable: boolean;
  /** Short redacted technical summary (<= ~200 chars) for a collapsed "Details" section. */
  detail?: string;
  /** Optional opaque support correlation ID; never part of the logged error text. */
  requestId?: string;
}

const MAX_DETAIL = 200;

export function supportRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
    && redactSecrets(value) === value ? value : undefined;
}

/** One-line, redacted, capped: no stack frames, no newlines, no key material. */
export function shortDetail(e: unknown, max = MAX_DETAIL): string {
  let s = e instanceof Error ? `${e.name && e.name !== "Error" ? `${e.name}: ` : ""}${e.message}` : typeof e === "string" ? e : (() => { try { return JSON.stringify(e) ?? String(e); } catch { return String(e); } })();
  s = redactSecrets(s ?? "");
  s = s.split("\n").filter((l) => !/^\s+at\s/.test(l)).join(" ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Full redacted detail for log files / console only. */
export function logDetail(e: unknown): string {
  const raw = e instanceof Error ? `${e.stack ?? e.message}${(e as any).detail ? `\n${(e as any).detail}` : ""}` : String(e);
  return redactSecrets(raw).slice(0, 8_000);
}

const fmtWait = (ms: number) => (ms < 90_000 ? `~${Math.max(1, Math.ceil(ms / 1000))} sec` : ms < 90 * 60_000 ? `~${Math.ceil(ms / 60_000)} min` : `~${Math.ceil(ms / 3_600_000)} h`);

/** Convert any thrown value into a calm, plain-English, actionable shape. */
export function describeError(e: unknown): UserError {
  const x = e as any;
  const msg = String(x?.message ?? e ?? "");
  const detail = shortDetail(e);
  const mk = (u: Omit<UserError, "detail">): UserError => ({ ...u, detail });

  if (x?.name === "ModelsUnavailableError" || x?.code === "MODELS_UNAVAILABLE") {
    const s = x.summary ?? {};
    const cause = s.cause ?? "unknown";
    const retryAfterMs: number | undefined = typeof s.retryAfterMs === "number" ? s.retryAfterMs : undefined;
    const wait = retryAfterMs !== undefined ? fmtWait(retryAfterMs) : undefined;
    const d = `${s.slots ?? "?"} slots (${s.keys ?? "?"} keys x ${s.models ?? "?"} models): ${Object.entries(s.counts ?? {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ") || "none ready"}${wait ? `; retry in ${wait}` : ""}`;
    const base = { retryAfterMs, detail: d };
    if (cause === "auth") return { ...base, kind: "models_auth", title: "Sign in required", message: "Your AiMagic session is missing or expired.", hint: "Sign in to your AiMagic account in Settings > Connections.", retryable: false, retryAfterMs: undefined };
    if (cause === "overload" || cause === "network") return { ...base, kind: "models_overloaded", title: "AI service is busy", message: "The AiMagic backend is busy right now.", hint: wait ? `This usually clears quickly. Try again in ${wait}.` : "This usually clears quickly. Try again in a minute.", retryable: true };
    if (cause === "model") return { ...base, kind: "models_unavailable", title: "No usable model", message: "None of the configured AI models could handle this request.", hint: "Clear custom model overrides in Settings > Connections to use the default backend routing.", retryable: false, retryAfterMs: undefined };
    if (cause !== "quota") return { ...base, kind: "models_unavailable", title: "No AI model is ready", message: "No configured AI model is ready right now.", hint: wait ? `Try again in ${wait}.` : "Try again, or check your model settings in Settings > Connections.", retryable: true };
    return { ...base, kind: "models_quota", title: "AiMagic quota limit reached", message: "You have reached your current AiMagic request limit.", hint: wait ? `Try again in ${wait}, or upgrade your plan in AiMagic.` : "Try again later, or check your daily quota in Settings > Connections.", retryable: true };
  }
  if (x?.name === "AbortError" || x?.code === "ABORT_ERR" || /^(aborted|cancell?ed|the operation was aborted)\b/i.test(msg) || /\bAborted\b/.test(msg) && msg.length < 40)
    return mk({ kind: "cancelled", title: "Stopped", message: "The request was cancelled.", retryable: true });
  if (isMalformedFunctionCall(e) || /\bMALFORMED_FUNCTION_CALL\b/.test(msg)) {
    const requestId = supportRequestId(x?.requestId);
    return { kind: "tool", title: "Couldn't prepare a tool call", message: "The AI returned an invalid tool request. That request wasn’t executed.", hint: "Review what finished, then ask Maya to continue from the last successful step rather than restarting.", retryable: false, detail: MALFORMED_FUNCTION_CALL, ...(requestId ? { requestId } : {}) };
  }
  if (isMalformedResponse(e)) {
    const requestId = supportRequestId(x?.requestId);
    return { kind: "tool", title: "The AI couldn’t finish this response", message: "The model returned an unusable response. No tool from that reply ran.", hint: "Ask Maya to continue from the last successful step. You do not need to restart the app.", retryable: false, detail: MALFORMED_RESPONSE, ...(requestId ? { requestId } : {}) };
  }
  if (x?.status === 503 && (x?.code === "MAINTENANCE_MODE" || x?.code === "GENERATION_DISABLED")) {
    const maintenance = x.code === "MAINTENANCE_MODE";
    const retryAfterMs = typeof x.retryAfterMs === "number" && Number.isFinite(x.retryAfterMs) && x.retryAfterMs > 0
      ? Math.min(x.retryAfterMs, 24 * 60 * 60 * 1000) : undefined;
    const requestId = supportRequestId(x.requestId);
    return {
      kind: "models_overloaded",
      title: maintenance ? "AiMagic maintenance" : "AiMagic generation is disabled",
      message: maintenance ? "AiMagic is temporarily under maintenance." : "An administrator temporarily turned off generation.",
      hint: retryAfterMs === undefined ? "Try again later." : `Try again in ${fmtWait(retryAfterMs)}.`,
      retryable: true,
      retryAfterMs,
      detail: x.code,
      ...(requestId ? { requestId } : {}),
    };
  }
  const generationIssues: Record<string, [string, string]> = {
    REQUEST_SYSTEM_TOO_LONG: ["The assistant instructions exceeded the AiMagic limit.", "Try a new conversation or ask the app administrator to shorten workspace instructions."],
    REQUEST_HISTORY_TOO_LONG: ["This conversation exceeded the AiMagic history limit.", "Start a new conversation and include only the context needed for the next step."],
    REQUEST_TOO_LARGE: ["This request exceeded the AiMagic size limit.", "Send fewer attachments or split the request into smaller parts."],
    REQUEST_EMPTY: ["There was no message content to send.", "Send a message or add an attachment."],
    REQUEST_INVALID: ["AiMagic rejected this request.", "Try a shorter request. If this persists, report the support reference when available."],
    REQUEST_REJECTED_UPSTREAM: ["The model provider rejected this request.", "If this persists, report the support reference when available."],
  };
  if (Object.hasOwn(generationIssues, x?.code) && (x?.status === 400 || x?.status === 413)) {
    const [message, hint] = generationIssues[x.code];
    const requestId = supportRequestId(x?.requestId);
    return { kind: "unknown", title: "Couldn’t send the request", message, hint, retryable: false, detail: x.code, ...(requestId ? { requestId } : {}) };
  }
  if (x?.name === "TimeoutError" || /timed? ?out|ETIMEDOUT|DEADLINE_EXCEEDED|no response/i.test(msg))
    return mk({ kind: "timeout", title: "Took too long", message: "The AI did not respond in time.", hint: "Try again. If this keeps happening, check your connection.", retryable: true });
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|fetch failed|network|offline|getaddrinfo/i.test(msg))
    return mk({ kind: "network", title: "Can't reach AiMagic", message: "Looks like you're offline or the connection dropped.", hint: "Check your internet connection and try again.", retryable: true });
  if (x?.status === 401 || x?.status === 403 || x?.code === "session_superseded" || /UNAUTHENTICATED|PERMISSION_DENIED|AIMAGIC_TOKEN|Sign in to AiMagic/i.test(msg))
    return mk({ kind: "auth", title: "Sign in required", message: x?.code === "session_superseded" ? "You signed in on another device, so this session ended." : "Your AiMagic session is missing or expired.", hint: "Sign in to AiMagic again to continue.", retryable: false });
  if (x?.status === 429 || x?.code === "DAILY_LIMIT_EXCEEDED" || x?.code === "RATE_LIMIT_EXCEEDED" || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
    const retryAfterMs = typeof x?.retryAfterMs === "number" ? x.retryAfterMs : 60_000;
    const isDaily = x?.code === "DAILY_LIMIT_EXCEEDED" || /daily/i.test(msg);
    return mk({
      kind: "models_quota",
      title: isDaily ? "Daily quota reached" : "Rate limit reached",
      message: isDaily ? "You have used your daily AiMagic request quota." : "Too many requests in a short window.",
      hint: `Try again in ${fmtWait(retryAfterMs)}.`,
      retryable: true,
      retryAfterMs,
    });
  }

  if (x?.status === 503 || /high demand|overloaded|UNAVAILABLE/i.test(msg))
    return mk({ kind: "models_overloaded", title: "AI service is busy", message: "The AI service is overloaded right now.", hint: "Try again in a minute.", retryable: true });
  if (x?.name === "ToolError" || x?.kind === "tool")
    return mk({ kind: "tool", title: "A tool failed", message: "One of the tools could not finish its job.", hint: "You can try again or rephrase the request.", retryable: true });
  return mk({ kind: "unknown", title: "Something went wrong", message: detail ? `Something went wrong: ${detail}` : "Something went wrong.", hint: "Try again. If it keeps happening, restart the app.", retryable: true });
}

/** Single plain-text line for CLIs and logs. */
export function formatErrorLine(u: UserError): string {
  return u.hint ? `${u.title}: ${u.message} ${u.hint}` : `${u.title}: ${u.message}`;
}
