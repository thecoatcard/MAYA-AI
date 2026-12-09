/** Pure helpers for the sandboxed email preview. No DOM access, so they are unit-testable. */
export interface EmailPreviewData {
  kind: "email";
  from?: string; to: string; cc?: string; subject: string;
  html?: string; text: string;
  attachments?: { name: string; size: number }[];
  note?: string;
}

/** Rendered html longer than this is never put in an iframe. */
export const MAX_HTML_CHARS = 400_000;
/** The iframe sandbox attribute must stay empty: no scripts, no same-origin, no popups, no forms. */
export const IFRAME_SANDBOX = "";
export const EMAIL_CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'";

export const isEmailPreview = (p: unknown): p is EmailPreviewData =>
  !!p && typeof p === "object" && (p as any).kind === "email" && typeof (p as any).subject === "string" && typeof (p as any).text === "string";

/** CSP + no-referrer first, then the untrusted markup. Our meta comes first so it is always in effect. */
export function buildSrcDoc(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${EMAIL_CSP}">`
    + `<meta name="referrer" content="no-referrer">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style>html,body{margin:0;padding:0;background:#fff}body{font-family:Arial,Helvetica,sans-serif;color:#222}</style>`
    + `</head><body>${html}</body></html>`;
}

/** True when the html would fetch something over https (img src, or css url()). */
export function detectRemoteImages(html: string): boolean {
  return /<img\b[^>]*?\bsrc\s*=\s*["']?\s*https:/i.test(html) || /url\(\s*["']?\s*https:/i.test(html);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export const byteSize = (s: string): number => new TextEncoder().encode(s).length;

export interface RenderPlan { canRender: boolean; html: string; remoteImages: boolean; note?: string; bytes: number }

/** Decide whether the rendered tab may use an iframe. Missing or oversized html falls back to plain text. */
export function planRender(p: Pick<EmailPreviewData, "html" | "text">): RenderPlan {
  const html = p.html ?? "";
  if (!html.trim()) return { canRender: false, html: "", remoteImages: false, bytes: 0, note: "No HTML body. Showing plain text." };
  if (html.length > MAX_HTML_CHARS)
    return { canRender: false, html: "", remoteImages: false, bytes: byteSize(html), note: `HTML is too large to preview (${Math.round(html.length / 1000)}k characters). Showing plain text.` };
  return { canRender: true, html, remoteImages: detectRemoteImages(html), bytes: byteSize(html) };
}

/** Frame width for the device toggle. */
export const frameWidth = (mode: "desktop" | "mobile"): number => (mode === "mobile" ? 375 : 600);
export const frameHeight = (expanded: boolean): number => (expanded ? 720 : 380);
