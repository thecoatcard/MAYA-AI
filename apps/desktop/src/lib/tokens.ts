/**
 * Non-colour design tokens as seen by JavaScript (GSAP, measurements). styles/tokens.css is the single source of truth: these
 * readers query the live computed value and fall back to the defaults below, which tokens.test.ts compares to the plain
 * values declared in tokens.css, so a tween and the CSS can never disagree about a duration or a size.
 */
export const TOKEN_DEFAULTS = {
  "--dur-fast": "120ms", "--dur-base": "160ms", "--dur-slow": "200ms",
  "--titlebar-h": "36px", "--statusbar-h": "24px", "--sidebar-w": "252px", "--activitybar-w": "48px", "--page-header-h": "60px", "--toolbar-h": "40px",
  "--control-h": "32px", "--control-h-sm": "28px", "--control-h-lg": "36px", "--row-h": "32px", "--row-h-2": "52px", "--table-row-h": "36px",
  "--panel-header-h": "32px", "--tab-h": "32px",
} as const;
export type TokenName = keyof typeof TOKEN_DEFAULTS;

/** Easings as GSAP strings, mirroring --ease-out / --ease-in-out in tokens.css (pinned by tokens.test.ts). */
export const EASE = { out: "cubic-bezier(.2, .7, .2, 1)", inOut: "cubic-bezier(.65, 0, .35, 1)" } as const;

export function cssToken(name: TokenName): string {
  if (typeof document !== "undefined") {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if (v) return v;
  }
  return TOKEN_DEFAULTS[name];
}

/** "160ms" -> 0.16 (seconds, GSAP's unit); "0.2s" -> 0.2. */
export function toSeconds(v: string): number {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return 0;
  return /ms\s*$/i.test(v) ? n / 1000 : n;
}
/** "54px" -> 54. */
export const toPx = (v: string): number => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);

export const tokenSeconds = (name: Extract<TokenName, `--dur-${string}`>) => toSeconds(cssToken(name));
export const tokenPx = (name: TokenName) => toPx(cssToken(name));
