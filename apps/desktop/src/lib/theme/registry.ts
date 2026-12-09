import coatcardDark from "../../themes/coatcard-dark.json";
import coatcardLight from "../../themes/coatcard-light.json";
import darkModernLike from "../../themes/dark-modern-like.json";
import solarizedDarkLike from "../../themes/solarized-dark-like.json";
import monokaiLike from "../../themes/monokai-like.json";
import highContrast from "../../themes/high-contrast.json";
import { REQUIRED_TOKENS, parseThemeJson, validateTheme, type ThemeDef, type ThemeType, type TokenKey } from "./schema.js";

/** Built-in themes, validated at module load (a broken built-in is a programming error, caught by the tests). */
export const BUILTIN_THEMES: readonly ThemeDef[] = [coatcardDark, coatcardLight, darkModernLike, solarizedDarkLike, monokaiLike, highContrast].map((t) => {
  const r = validateTheme(t);
  if (!r.ok) throw new Error(`built-in theme ${(t as { id?: string }).id} is invalid: ${r.errors.join("; ")}`);
  return r.theme;
});

export const DEFAULT_DARK_ID = "coatcard-dark";
export const DEFAULT_LIGHT_ID = "coatcard-light";
/** Base theme a partial user theme inherits missing tokens from, by type. */
const BASE_FOR: Record<ThemeType, string> = { dark: DEFAULT_DARK_ID, light: DEFAULT_LIGHT_ID, hc: "high-contrast" };

export const USER_THEMES_KEY = "coatcard.themes.user";
export const MAX_USER_THEMES = 24;

const builtinById = new Map(BUILTIN_THEMES.map((t) => [t.id, t]));
export const isBuiltinId = (id: string) => builtinById.has(id);

/** A theme with every required token present (user themes inherit the rest from the base theme of their type). */
export interface ResolvedTheme extends ThemeDef { tokens: Partial<Record<TokenKey, string>> & Record<(typeof REQUIRED_TOKENS)[number], string>; builtin: boolean }

export function resolveTheme(def: ThemeDef): ResolvedTheme {
  const base = builtinById.get(BASE_FOR[def.type])!;
  const tokens = { ...base.tokens, ...def.tokens } as ResolvedTheme["tokens"];
  // Optional tokens the base sets but the user theme does not should not leak between very different palettes.
  for (const k of Object.keys(base.tokens) as TokenKey[]) if (!(REQUIRED_TOKENS as readonly string[]).includes(k) && !(k in def.tokens)) delete tokens[k];
  return { ...def, tokens, builtin: builtinById.has(def.id) };
}

export function loadUserThemes(storage: Pick<Storage, "getItem"> | undefined = safeStorage()): ThemeDef[] {
  try {
    const raw = storage?.getItem(USER_THEMES_KEY);
    if (!raw) return [];
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const out: ThemeDef[] = [];
    for (const item of list.slice(0, MAX_USER_THEMES)) {
      const r = parseThemeJson(JSON.stringify(item));
      if (r.ok && !builtinById.has(r.theme.id) && !out.some((t) => t.id === r.theme.id)) out.push(r.theme);
    }
    return out;
  } catch { return []; }
}

export function saveUserThemes(list: ThemeDef[], storage: Pick<Storage, "setItem"> | undefined = safeStorage()): void {
  try { storage?.setItem(USER_THEMES_KEY, JSON.stringify(list.slice(0, MAX_USER_THEMES))); } catch { /* storage unavailable */ }
}

export type ImportResult = { ok: true; theme: ThemeDef; replaced: boolean; list: ThemeDef[] } | { ok: false; errors: string[] };

/** Validates and adds (or replaces, by id) a user theme. Built-in ids cannot be overwritten. */
export function importUserTheme(text: string, current: ThemeDef[]): ImportResult {
  const r = parseThemeJson(text);
  if (!r.ok) return r;
  if (builtinById.has(r.theme.id)) return { ok: false, errors: [`id "${r.theme.id}" belongs to a built-in theme; choose another id`] };
  const idx = current.findIndex((t) => t.id === r.theme.id);
  if (idx < 0 && current.length >= MAX_USER_THEMES) return { ok: false, errors: [`at most ${MAX_USER_THEMES} imported themes; delete one first`] };
  const list = idx >= 0 ? current.map((t, i) => (i === idx ? r.theme : t)) : [...current, r.theme];
  return { ok: true, theme: r.theme, replaced: idx >= 0, list };
}

export function findTheme(id: string, user: ThemeDef[]): ThemeDef | undefined {
  return builtinById.get(id) ?? user.find((t) => t.id === id);
}

/** Serialises a theme for export (resolved, so the file is self-contained). */
export function exportThemeJson(def: ThemeDef): string {
  const r = resolveTheme(def);
  const { builtin: _b, ...rest } = r;
  return JSON.stringify({ $schema: "coatcard-theme/1", id: rest.id, name: rest.name, type: rest.type, tokens: rest.tokens }, null, 2) + "\n";
}

function safeStorage(): Storage | undefined {
  try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; }
}
