/**
 * Strict CSS colour parser + WCAG contrast maths. Pure, no DOM. This is the ONLY gate a theme colour passes through:
 * anything it cannot fully and exactly parse is rejected, so no value that reaches `style.setProperty` can carry
 * `var()`, `url()`, `;`, `{}`, `\`, comments, expressions or any other CSS.
 */
export interface Rgba { r: number; g: number; b: number; a: number }

const HEX = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NUM = "[+-]?(?:\\d+\\.?\\d*|\\.\\d+)";
const RGB = new RegExp(`^rgba?\\(\\s*(${NUM})(%?)\\s*[, ]\\s*(${NUM})(%?)\\s*[, ]\\s*(${NUM})(%?)\\s*(?:[,/]\\s*(${NUM})(%?)\\s*)?\\)$`, "i");
const HSL = new RegExp(`^hsla?\\(\\s*(${NUM})(?:deg)?\\s*[, ]\\s*(${NUM})%\\s*[, ]\\s*(${NUM})%\\s*(?:[,/]\\s*(${NUM})(%?)\\s*)?\\)$`, "i");

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export const MAX_COLOR_LENGTH = 64;

/** Parses #rgb[a], #rrggbb[aa], rgb()/rgba(), hsl()/hsla(). Returns null for anything else. */
export function parseColor(input: unknown): Rgba | null {
  if (typeof input !== "string" || input.length > MAX_COLOR_LENGTH) return null;
  const s = input;
  let m = HEX.exec(s);
  if (m) {
    let h = m[1]!;
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
  }
  m = RGB.exec(s);
  if (m) {
    const ch = (v: string, pct: string) => clamp(pct ? (parseFloat(v) / 100) * 255 : parseFloat(v), 0, 255);
    const a = m[7] === undefined ? 1 : clamp(m[8] ? parseFloat(m[7]) / 100 : parseFloat(m[7]), 0, 1);
    return { r: ch(m[1]!, m[2]!), g: ch(m[3]!, m[4]!), b: ch(m[5]!, m[6]!), a };
  }
  m = HSL.exec(s);
  if (m) {
    const h = ((parseFloat(m[1]!) % 360) + 360) % 360, sat = clamp(parseFloat(m[2]!), 0, 100) / 100, l = clamp(parseFloat(m[3]!), 0, 100) / 100;
    const a = m[4] === undefined ? 1 : clamp(m[5] ? parseFloat(m[4]) / 100 : parseFloat(m[4]), 0, 1);
    const k = (n: number) => (n + h / 30) % 12, f = (n: number) => l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
    return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a };
  }
  return null;
}

export const isValidColor = (v: unknown): v is string => parseColor(v) !== null;

const hex2 = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");
/** Canonical `#rrggbb` / `#rrggbbaa`. */
export function toHex(c: Rgba): string {
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a < 1 ? hex2(c.a * 255) : ""}`;
}

/** Composites `fg` over an opaque `bg`. */
export function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}

const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export const luminance = (c: Rgba) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);

/** WCAG 2.x contrast ratio; translucent foregrounds are composited over `bg`, translucent `bg` over `under` (default black). */
export function contrast(fg: Rgba, bg: Rgba, under: Rgba = { r: 0, g: 0, b: 0, a: 1 }): number {
  const b = bg.a < 1 ? over(bg, under) : bg;
  const f = fg.a < 1 ? over(fg, b) : fg;
  const [hi, lo] = [luminance(f), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
