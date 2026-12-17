import { z } from "zod";
import { isValidColor } from "./color.js";

/**
 * Theme definition: the semantic colour layer. A theme file is JSON, VS Code-like:
 *   { "$schema": "coatcard-theme/1", "id": "my-theme", "name": "My Theme", "type": "dark", "tokens": { "surface.base": "#101010", ... } }
 * Token key `a.b` becomes the CSS custom property `--t-a-b` on :root (the `--t-` layer; styles/tokens.css aliases it to semantic names). Only the keys below exist; unknown keys are rejected.
 * Optional keys fall back (in CSS) to the core tokens, and a user theme that omits required keys inherits them from the
 * built-in base theme of the same `type` (see registry.resolveTheme).
 */
export const THEME_SCHEMA_ID = "coatcard-theme/1";
export const THEME_TYPES = ["dark", "light", "hc"] as const;
export type ThemeType = (typeof THEME_TYPES)[number];
export const MAX_THEME_BYTES = 64 * 1024;
export const THEME_SIZE_ERROR = `Theme file exceeds the ${MAX_THEME_BYTES / 1024} KiB limit.`;

/** Required core tokens (every built-in sets all of them). */
export const REQUIRED_TOKENS = [
  "surface.base", "surface.raised", "surface.overlay", "surface.high", "list.hover",
  "border.subtle", "border.default", "border.strong",
  "text.primary", "text.strong", "text.secondary", "text.onAccent",
  "accent.base", "accent.alt", "accent.gradFrom", "accent.gradTo",
  "status.ok", "status.warn", "status.bad", "status.info", "status.dangerSolid", "text.onSolid",
  "scrim", "shadow.color",
  "code.bg", "code.head",
  "chat.userBubbleFrom", "chat.userBubbleTo", "chat.userFg",
  "kind.pptx", "kind.docx", "kind.xlsx", "kind.pdf", "kind.image", "kind.code", "kind.md",
  "syntax.kw", "syntax.str", "syntax.com", "syntax.num", "syntax.fn", "syntax.type", "syntax.attr", "syntax.var", "syntax.add", "syntax.del",
] as const;

/**
 * Required tokens the app no longer consumes (design system section 2, decision D8). They stay in the schema so old user themes and
 * exports keep validating; the app uses only accent.base and chat.userBubbleFrom (as a solid colour). Dropped in the next schema version.
 */
export const DEPRECATED_TOKENS = ["accent.gradFrom", "accent.gradTo", "chat.userBubbleTo"] as const;

/** Optional IDE-style tokens; CSS provides a default derived from the core tokens. */
export const OPTIONAL_TOKENS = [
  "titleBar.bg", "activityBar.bg", "activityBar.fg", "sideBar.bg", "statusBar.bg", "statusBar.fg", "editor.bg",
  "tab.activeBg", "tab.inactiveBg", "input.bg", "input.border", "focus.border", "sash.hover", "sash.active",
  "terminal.bg", "terminal.fg", "text.link",
] as const;

export type RequiredToken = (typeof REQUIRED_TOKENS)[number];
export type OptionalToken = (typeof OPTIONAL_TOKENS)[number];
export type TokenKey = RequiredToken | OptionalToken;
export const ALL_TOKENS: readonly TokenKey[] = [...REQUIRED_TOKENS, ...OPTIONAL_TOKENS];
const KNOWN = new Set<string>(ALL_TOKENS);

export const tokenVar = (key: string) => `--t-${key.replace(/\./g, "-")}`;

const idRe = /^[a-z0-9][a-z0-9-]{1,47}$/;

export const themeSchema = z.object({
  $schema: z.literal(THEME_SCHEMA_ID).optional(),
  id: z.string().regex(idRe, "id must be 2-48 chars of a-z, 0-9 and -"),
  name: z.string().trim().min(1).max(48).refine((s) => !/[<>\u0000-\u001f]/.test(s), "name contains invalid characters"),
  type: z.enum(THEME_TYPES),
  tokens: z.record(z.string(), z.string()).superRefine((tokens, ctx) => {
    const keys = Object.keys(tokens);
    if (keys.length > ALL_TOKENS.length) ctx.addIssue({ code: "custom", message: `too many tokens (max ${ALL_TOKENS.length})` });
    for (const k of keys) {
      if (!KNOWN.has(k)) { ctx.addIssue({ code: "custom", path: [k], message: `unknown token "${k.slice(0, 40)}"` }); continue; }
      if (!isValidColor(tokens[k])) ctx.addIssue({ code: "custom", path: [k], message: `"${k}" is not a valid colour (use #hex, rgb(), rgba(), hsl() or hsla())` });
    }
  }),
}).strict();

export interface ThemeDef { $schema?: typeof THEME_SCHEMA_ID; id: string; name: string; type: ThemeType; tokens: Partial<Record<TokenKey, string>> }

export type ThemeParse = { ok: true; theme: ThemeDef } | { ok: false; errors: string[] };

/** Validates an already-parsed value. */
export function validateTheme(value: unknown): ThemeParse {
  // zod's record() skips "__proto__"; inspect own keys ourselves so such a key is an error, not silently ignored.
  const raw = value && typeof value === "object" ? (value as { tokens?: unknown }).tokens : undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const bad = Object.keys(raw).filter((k) => !KNOWN.has(k));
    if (bad.length) return { ok: false, errors: bad.slice(0, 12).map((k) => `tokens.${k.slice(0, 40)}: unknown token`) };
  }
  const r = themeSchema.safeParse(value);
  if (r.success) return { ok: true, theme: r.data as ThemeDef };
  const errors = r.error.issues.slice(0, 12).map((i) => (i.path.length ? `${i.path.map(String).join(".")}: ` : "") + i.message);
  return { ok: false, errors };
}

/** Validates untrusted theme text (file import, localStorage): size cap, JSON syntax, then the schema. */
export function parseThemeJson(text: string): ThemeParse {
  if (typeof text !== "string") return { ok: false, errors: ["theme is not text"] };
  if (text.length > MAX_THEME_BYTES || new TextEncoder().encode(text).length > MAX_THEME_BYTES) return { ok: false, errors: [THEME_SIZE_ERROR] };
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { ok: false, errors: ["not valid JSON"] }; }
  return validateTheme(v);
}

/** Missing required tokens of a (possibly partial) token map. */
export const missingRequired = (tokens: Partial<Record<string, string>>) => REQUIRED_TOKENS.filter((k) => !tokens[k]);

/** Where each optional token falls back to (mirrors the defaults declared in styles/tokens.css; pinned by a test). */
export const OPTIONAL_FALLBACK: Record<OptionalToken, RequiredToken> = {
  "titleBar.bg": "surface.base", "activityBar.bg": "surface.base", "activityBar.fg": "text.secondary", "sideBar.bg": "surface.base",
  "statusBar.bg": "surface.base", "statusBar.fg": "text.secondary", "editor.bg": "surface.base",
  "tab.activeBg": "surface.base", "tab.inactiveBg": "surface.raised", "input.bg": "surface.base", "input.border": "border.strong",
  "focus.border": "accent.base", "sash.hover": "accent.base", "sash.active": "accent.base",
  "terminal.bg": "code.bg", "terminal.fg": "text.primary", "text.link": "accent.base",
};
