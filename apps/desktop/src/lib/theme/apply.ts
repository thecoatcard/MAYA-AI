import { themeFade } from "../motion.js";
import { ALL_TOKENS, tokenVar, type ThemeType } from "./schema.js";
import { parseColor, toHex } from "./color.js";
import type { ResolvedTheme } from "./registry.js";

/** Cache read by public/theme-boot.js before first paint. Keep the shape in sync with that file. */
export const THEME_CACHE_KEY = "coatcard.theme.cache";
export interface ThemeCache { v: 1; id: string; type: ThemeType; vars: Record<string, string> }

/** CSS custom-property map for a resolved theme (canonicalised colours; nothing but parsed colours reaches CSS). */
export function themeVars(theme: ResolvedTheme): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALL_TOKENS) {
    const raw = theme.tokens[key];
    if (raw === undefined) continue;
    const c = parseColor(raw);
    if (c) out[tokenVar(key)] = toHex(c);
  }
  return out;
}

export interface ApplyOptions { animate?: boolean; persist?: boolean }

/**
 * Applies a theme to :root through `style.setProperty` (never by injecting CSS text), sets `data-theme` and `color-scheme`,
 * cross-fades colours briefly (shortened under Motion Reduced, skipped under Off; see themeFade) and refreshes the boot cache.
 */
export function applyTheme(theme: ResolvedTheme, opts: ApplyOptions = {}): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (opts.animate) themeFade(300);
  const vars = themeVars(theme);
  for (const key of ALL_TOKENS) { const name = tokenVar(key); if (!(name in vars)) root.style.removeProperty(name); }
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  root.dataset.theme = theme.type;
  root.style.colorScheme = theme.type === "light" ? "light" : "dark";
  if (opts.persist !== false) {
    try {
      const cache: ThemeCache = { v: 1, id: theme.id, type: theme.type, vars };
      localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(cache));
    } catch { /* storage unavailable */ }
  }
}
