import { redactSecrets } from "@coatcard/core";

/** Mirror of core's ToolPreview (kept structural so the sidecar stays decoupled). */
export interface EmailPreview {
  kind: "email";
  from?: string;
  to: string;
  cc?: string;
  subject: string;
  html?: string;
  text: string;
  attachments?: { name: string; size: number }[];
  note?: string;
}

export const MAX_PREVIEW_HTML = 300 * 1024;
const MAX_PREVIEW_TEXT = 100 * 1024;
const s = (v: unknown, max: number) => (typeof v === "string" ? redactSecrets(v).slice(0, max) : undefined);

/** Validate/cap a tool preview before it goes to the renderer. Returns undefined for anything malformed. Never includes credentials. */
export function safePreview(p: unknown): EmailPreview | undefined {
  if (!p || typeof p !== "object") return undefined;
  const o = p as Record<string, unknown>;
  if (o.kind !== "email" || typeof o.to !== "string" || typeof o.subject !== "string" || typeof o.text !== "string") return undefined;
  const out: EmailPreview = { kind: "email", to: s(o.to, 2000)!, subject: s(o.subject, 1000)!, text: s(o.text, MAX_PREVIEW_TEXT)! };
  const from = s(o.from, 320); if (from) out.from = from;
  const cc = s(o.cc, 2000); if (cc) out.cc = cc;
  let note = s(o.note, 1000);
  if (typeof o.html === "string") {
    if (Buffer.byteLength(o.html, "utf8") <= MAX_PREVIEW_HTML) out.html = o.html;
    else note = [note, `HTML preview omitted: larger than ${MAX_PREVIEW_HTML / 1024} KB (the plain-text version is shown).`].filter(Boolean).join(" ");
  }
  if (Array.isArray(o.attachments)) {
    out.attachments = o.attachments.slice(0, 30)
      .filter((a): a is { name: string; size: number } => !!a && typeof (a as any).name === "string" && typeof (a as any).size === "number")
      .map((a) => ({ name: a.name.slice(0, 200), size: a.size }));
  }
  if (note) out.note = note;
  return out;
}

/** Event-data fragment: `{ preview }` when there is a valid one, else nothing. */
export const previewField = (p: unknown): { preview?: EmailPreview } => {
  const v = safePreview(p);
  return v ? { preview: v } : {};
};
