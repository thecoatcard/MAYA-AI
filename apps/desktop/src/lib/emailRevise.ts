/** Pure helpers for revising an email on its approval card. No DOM or transport access. */
export type EmailFormat = "plain" | "professional" | "custom";
export type EmailTheme = "indigo" | "emerald" | "slate" | "sunset";
export interface DesignPatch { format?: EmailFormat; theme?: EmailTheme; accent?: string }
export type ReviseScope = "content" | "design" | "both";
export interface Feedback { text: string; scope: ReviseScope }

export const FORMATS: { id: EmailFormat; label: string }[] = [
  { id: "professional", label: "Professional" }, { id: "custom", label: "Custom page" }, { id: "plain", label: "Plain text" },
];
/** `color` is swatch data only. */
export const THEMES: { id: EmailTheme; label: string; color: string }[] = [
  { id: "indigo", label: "Indigo", color: "#4f46e5" }, { id: "emerald", label: "Emerald", color: "#059669" },
  { id: "slate", label: "Slate", color: "#475569" }, { id: "sunset", label: "Sunset", color: "#ea580c" },
];
export const SCOPES: { id: ReviseScope; label: string }[] = [{ id: "content", label: "Content" }, { id: "design", label: "Design" }, { id: "both", label: "Both" }];
export const DEFAULT_SCOPE: ReviseScope = "both";
export const MAX_FEEDBACK = 2000;
export const SUGGESTIONS: { label: string; text: string }[] = [
  { label: "Shorter", text: "Make it shorter." }, { label: "More formal", text: "Use a more formal tone." },
  { label: "More casual", text: "Use a more casual, friendly tone." }, { label: "Add a button", text: "Add a call-to-action button." },
  { label: "Fix grammar", text: "Fix any grammar and spelling." }, { label: "Translate to Hindi", text: "Translate it to Hindi." },
];

export const isHex = (s: string): boolean => /^#[0-9a-f]{6}$/i.test(s.trim());
/** Accepts "abc123" or "#ABC123"; returns lowercase "#rrggbb" or null. */
export function normalizeHex(s: string): string | null {
  const t = s.trim();
  const v = t.startsWith("#") ? t : "#" + t;
  return isHex(v) ? v.toLowerCase() : null;
}

/** Merge a change into a patch. An `undefined` value removes the key. An invalid accent is dropped. */
export function mergePatch(prev: DesignPatch, change: { [K in keyof DesignPatch]?: DesignPatch[K] | undefined }): DesignPatch {
  const out: DesignPatch = { ...prev };
  for (const k of Object.keys(change) as (keyof DesignPatch)[]) {
    const v = change[k];
    if (v === undefined) { delete out[k]; continue; }
    if (k === "accent") { const h = normalizeHex(String(v)); if (h) out.accent = h; else delete out.accent; }
    else (out as any)[k] = v;
  }
  return out;
}
export const hasPatch = (p: DesignPatch): boolean => !!(p.format || p.theme || p.accent);

const fLabel = (f: EmailFormat) => FORMATS.find((x) => x.id === f)?.label ?? f;
const tLabel = (t: EmailTheme) => THEMES.find((x) => x.id === t)?.label ?? t;
/** "theme Emerald, format Plain text, accent #112233" ("" when nothing is pending). */
export function patchSummary(p: DesignPatch): string {
  const parts: string[] = [];
  if (p.theme) parts.push(`theme ${tLabel(p.theme)}`);
  if (p.format) parts.push(`format ${fLabel(p.format)}`);
  if (p.accent) parts.push(`accent ${p.accent}`);
  return parts.join(", ");
}
/** Send button label that reflects the pending design: "Send email · Emerald". */
export function sendLabel(base: string, p: DesignPatch): string {
  const tag = p.theme ? tLabel(p.theme) : p.accent ? p.accent : p.format ? fLabel(p.format) : "";
  return tag ? `${base} · ${tag}` : base;
}
/** Pick the design fields a permission's args summary already knows (used as the reset baseline). */
export function baselinePatch(args: unknown): DesignPatch {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const out: DesignPatch = {};
  if (FORMATS.some((f) => f.id === a.format)) out.format = a.format as EmailFormat;
  if (THEMES.some((t) => t.id === a.theme)) out.theme = a.theme as EmailTheme;
  if (typeof a.accent === "string" && normalizeHex(a.accent)) out.accent = normalizeHex(a.accent)!;
  return out;
}

/** Append a quick suggestion to the textarea content without duplicating it. */
export function appendSuggestion(text: string, suggestion: string): string {
  const base = text.replace(/\s+$/, "");
  if (!base) return suggestion;
  if (base.toLowerCase().includes(suggestion.toLowerCase())) return text;
  return `${base}${/[.!?,;:]$/.test(base) ? " " : ". "}${suggestion}`;
}
export const normalizeScope = (s: unknown): ReviseScope => (s === "content" || s === "design" || s === "both" ? s : DEFAULT_SCOPE);
export const canRevise = (text: string, sending: boolean): boolean => !sending && text.trim().length > 0;
/** Build the `feedback` param: trimmed, clipped to 2000 chars, null when empty. */
export function buildFeedback(text: string, scope?: unknown): Feedback | null {
  const t = text.trim().slice(0, MAX_FEEDBACK);
  return t ? { text: t, scope: normalizeScope(scope) } : null;
}
export function revisionLine(text: string, max = 140): string {
  const t = text.replace(/\s+/g, " ").trim();
  return `Revision requested: ${t.length > max ? t.slice(0, max - 1) + "…" : t} — regenerating…`;
}

/** Ignore responses that are not from the most recent request. */
export function createStaleGuard() {
  let n = 0;
  return { next: () => ++n, isCurrent: (t: number) => t === n, invalidate: () => { n++; } };
}
