/** User-safe error shape emitted by the sidecar (`error` event, field `error`). Mirrors describeError() in @coatcard/core. */
export interface UiError {
  kind: string;
  title: string;
  message: string;
  hint?: string;
  retryAfterMs?: number;
  retryable: boolean;
  detail?: string;
  requestId?: string;
}

const cap = (s: unknown, n: number) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * Normalise an `error` event payload. Prefers the structured `error` field; for older/foreign payloads it falls back to a
 * generic card with a short capped reason, so a raw dump can never be rendered.
 */
export function toUiError(d: any): UiError {
  const e = d?.error;
  if (e && typeof e === "object" && typeof e.title === "string" && typeof e.message === "string") {
    const requestId = e.kind !== "cancelled" && typeof e.requestId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(e.requestId) ? e.requestId : undefined;
    return {
      ...(requestId ? { requestId } : {}),
      kind: cap(e.kind || "unknown", 32),
      title: cap(e.title, 80),
      message: cap(e.message, 300),
      ...(e.hint ? { hint: cap(e.hint, 240) } : {}),
      ...(typeof e.retryAfterMs === "number" && e.retryAfterMs > 0 ? { retryAfterMs: Math.min(e.retryAfterMs, 24 * 3_600_000) } : {}),
      retryable: e.retryable !== false,
      ...(e.detail ? { detail: cap(e.detail, 220) } : {}),
    };
  }
  const raw = cap(typeof d?.message === "string" ? d.message : d, 200);
  return { kind: "unknown", title: "Something went wrong", message: "The last request did not finish.", hint: "Try again. If it keeps happening, restart the app.", retryable: true, ...(raw ? { detail: raw } : {}) };
}

/** "Try again in 1:05" style label for the retry button; undefined when it can be used now. */
export function retryCountdown(remainingMs: number): string | undefined {
  if (remainingMs <= 0) return undefined;
  const s = Math.ceil(remainingMs / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${String(s % 60).padStart(2, "0")}`;
}
