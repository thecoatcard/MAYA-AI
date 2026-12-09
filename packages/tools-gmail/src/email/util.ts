/** Small shared helpers for the email renderer (zero dependencies). */

export const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  mdash: "—", ndash: "–", hellip: "…", bull: "•", middot: "·", rarr: "→", larr: "←",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", times: "×",
  euro: "€", pound: "£", yen: "¥", deg: "°", colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")",
  sol: "/", bsol: "\\", num: "#", semi: ";", comma: ",", period: ".", lowbar: "_", excl: "!", quest: "?", equals: "=",
};

/** Decode numeric and common named entities (also the ones used to obfuscate URL schemes). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
      return String.fromCodePoint(n);
    }
    const v = NAMED[e.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

/** Only absolute https / mailto / tel links are allowed anywhere in an email. Returns the normalised URL or undefined. */
const INVISIBLE = new RegExp("[" + "\x00-\x20\x7f-\x9f" + String.fromCharCode(0x200b) + "-" + String.fromCharCode(0x200f) + String.fromCharCode(0x2028, 0x2029, 0xfeff) + "]+", "g");
export function safeUrl(raw: string, schemes: readonly string[] = ["https", "mailto", "tel"]): string | undefined {
  // eslint-disable-next-line no-control-regex
  const u = decodeEntities(raw).replace(INVISIBLE, "");
  if (!u || u.length > 2048) return undefined;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(u);
  if (!m) return undefined;
  const scheme = m[1].toLowerCase();
  if (!schemes.includes(scheme)) return undefined;
  if (/["'<>`\\]/.test(u)) return undefined;
  if (scheme === "https") {
    try { const url = new URL(u); if (!url.hostname || url.username || url.password) return undefined; return u; } catch { return undefined; }
  }
  if (scheme === "mailto" && !/^mailto:[^\s@]+@[^\s@]+/i.test(u)) return undefined;
  if (scheme === "tel" && !/^tel:[+0-9().;=a-z-]+$/i.test(u)) return undefined;
  return u;
}

// ---- colours ----
const hex = (c: string) => { const m = /^#([0-9a-f]{6})$/i.exec(c); if (!m) throw new Error(`bad colour ${c}`); const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
export const isHexColor = (c: unknown): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);
const toHex = (r: number[]) => "#" + r.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
/** mix(a, b, t): t=0 -> a, t=1 -> b. */
export const mix = (a: string, b: string, t: number) => { const x = hex(a), y = hex(b); return toHex(x.map((v, i) => v + (y[i] - v) * t)); };
export const luminance = (c: string) => { const [r, g, b] = hex(c).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

export interface Theme { name: string; accent: string; dark: string; soft: string; onAccent: string; link: string; subtitle: string }
const mk = (name: string, accent: string, link = accent): Theme => {
  const onAccent = contrast(accent, "#ffffff") >= 4.5 ? "#ffffff" : "#111827";
  const dark = mix(accent, "#000000", 0.25);
  return { name, accent, dark, soft: mix(accent, "#ffffff", 0.92), onAccent, link, subtitle: onAccent === "#ffffff" ? mix(dark, "#ffffff", 0.82) : "#1f2937" };
};
export const THEMES: Record<string, Theme> = {
  indigo: mk("indigo", "#4f46e5", "#4338ca"),
  emerald: mk("emerald", "#047857"),
  slate: mk("slate", "#334155", "#1d4ed8"),
  sunset: mk("sunset", "#c2410c"),
};
export const THEME_NAMES = Object.keys(THEMES) as [string, ...string[]];
export function resolveTheme(theme?: string, accent?: string): Theme {
  if (accent !== undefined) {
    if (!isHexColor(accent)) throw new Error(`accent must be a #rrggbb colour, got "${accent}"`);
    const a = accent.toLowerCase();
    return mk("custom", a, contrast(a, "#ffffff") >= 4.5 ? a : mix(a, "#000000", 0.4));
  }
  if (theme === undefined) return THEMES.indigo;
  const t = THEMES[theme.toLowerCase()];
  if (!t) throw new Error(`Unknown theme "${theme}". Available: ${THEME_NAMES.join(", ")}`);
  return t;
}

export const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif";
export const MONO = "SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace";
export const NEUTRAL = { page: "#f3f4f6", card: "#ffffff", text: "#1f2937", muted: "#6b7280", border: "#e5e7eb", quoteBg: "#f9fafb", codeBg: "#f3f4f6", quoteText: "#374151" };
