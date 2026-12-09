/** Mask configuration values, while preserving useful non-secret MCP diagnostics. */
export const maskedSecret = (_value: string): string => "••••••••";

/**
 * Renderer-side redaction for diagnostic text. It mirrors the token patterns of redactSecrets() in packages/core/src/redact.ts on purpose:
 * the renderer must not import `@coatcard/core` (its barrel pulls Node modules such as `node:fs` into the browser bundle and crashes the page).
 * The sidecar already redacts what it sends; this is a second line of defence for text shown in the UI.
 */
const redactText = (s: string): string =>
  String(s)
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/\bAQ\.[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{20,}/g, "[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, "$1[REDACTED]")
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^\s"',]+/gi, "$1[REDACTED]");

export const redactMcpDetail = (value: string): string => redactText(value).slice(0, 500);
