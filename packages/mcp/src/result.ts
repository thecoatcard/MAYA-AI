import { redactSecrets, truncateOutput } from "@coatcard/core";

/** Strip control characters (keep \n and \t) and bidi/line-separator tricks so a server cannot smuggle odd framing. */
export const clean = (s: string) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu, "");

export function clip(s: string, max: number): string {
  s = clean(s).replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 3) + "..." : s;
}

export interface FormattedResult { text: string; isError: boolean }

const approxBytes = (b64: unknown) => (typeof b64 === "string" ? Math.floor((b64.length * 3) / 4) : 0);

/** Turn an MCP CallToolResult into plain text: text blocks verbatim, images/audio/resources summarised (never dumped). */
export function formatContent(res: any): FormattedResult {
  const parts: string[] = [];
  const content: any[] = Array.isArray(res?.content) ? res.content : [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    switch (c.type) {
      case "text": if (typeof c.text === "string") parts.push(c.text); break;
      case "image": parts.push(`[image omitted: ${clip(String(c.mimeType ?? "unknown"), 40)}, ${approxBytes(c.data)} bytes]`); break;
      case "audio": parts.push(`[audio omitted: ${clip(String(c.mimeType ?? "unknown"), 40)}, ${approxBytes(c.data)} bytes]`); break;
      case "resource_link": parts.push(`[resource link: ${clip(String(c.uri ?? ""), 300)}${c.name ? ` (${clip(String(c.name), 80)})` : ""}]`); break;
      case "resource": {
        const r = c.resource ?? {};
        if (typeof r.text === "string") parts.push(r.text);
        else parts.push(`[embedded resource omitted: ${clip(String(r.uri ?? ""), 300)}, ${clip(String(r.mimeType ?? "binary"), 40)}, ${approxBytes(r.blob)} bytes]`);
        break;
      }
      default: parts.push(`[unsupported content type omitted: ${clip(String(c.type), 40)}]`);
    }
  }
  if (!parts.length && res?.structuredContent !== undefined) {
    try { parts.push(JSON.stringify(res.structuredContent, null, 1)); } catch { /* ignore */ }
  }
  return { text: parts.join("\n"), isError: res?.isError === true };
}

/**
 * Final model-facing text: control chars removed, secrets redacted, capped, framed as untrusted data
 * (the system prompt's UNTRUSTED_NOTICE names MCP servers).
 */
export function frameResult(server: string, tool: string, text: string, maxChars: number, kind: "result" | "error" = "result"): string {
  // cap the raw size first so redaction never runs on hundreds of MB
  let body = text.length > maxChars * 4 ? text.slice(0, maxChars * 3) + "\n[... output cut ...]\n" + text.slice(text.length - maxChars) : text;
  body = truncateOutput(redactSecrets(clean(body)), maxChars);
  body = body.replace(/<\/mcp-result/gi, "<\\/mcp-result");
  const attr = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return `<mcp-result server="${attr(server)}" tool="${attr(tool)}" trust="untrusted"${kind === "error" ? ' status="error"' : ""}>\n${body || "(empty result)"}\n</mcp-result>`;
}

/** Redacted, single-line, capped error text for status/UI/logs. */
export function shortError(e: unknown, max = 300): string {
  const m = e instanceof Error ? e.message : String(e);
  return clip(redactSecrets(m), max);
}
