const secrets = new Set<string>();

/** Register an exact secret value (e.g. an API key) so redactSecrets() scrubs it wherever it appears. */
export function registerSecret(v: string | undefined) {
  if (v && v.length >= 8) secrets.add(v);
}

/** Remove API keys / bearer tokens from text destined for logs, UI, or model context. */
export function redactSecrets(s: string): string {
  let out = String(s);
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  return out
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/\bAQ\.[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{20,}/g, "[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, "$1[REDACTED]")
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^\s"',]+/gi, "$1[REDACTED]");
}

/** Redact an Error in place (message and stack) and return it. Never throws. */
export function redactError<T>(e: T): T {
  try {
    const x = e as any;
    if (x && typeof x === "object") {
      if (typeof x.message === "string") x.message = redactSecrets(x.message);
      if (typeof x.stack === "string") x.stack = redactSecrets(x.stack);
    }
  } catch {}
  return e;
}
