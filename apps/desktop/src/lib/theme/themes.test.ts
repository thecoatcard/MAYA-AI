import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contrast, over, parseColor, toHex, type Rgba } from "./color.js";
import { ALL_TOKENS, DEPRECATED_TOKENS, MAX_THEME_BYTES, OPTIONAL_FALLBACK, OPTIONAL_TOKENS, REQUIRED_TOKENS, parseThemeJson, tokenVar, validateTheme, type ThemeDef, type TokenKey } from "./schema.js";
import { BUILTIN_THEMES, exportThemeJson, importUserTheme, resolveTheme } from "./registry.js";

const SRC = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");

/** Effective colour of a token for a theme (optional tokens fall back like the CSS does). */
function tok(t: ThemeDef, key: string): Rgba {
  const v = t.tokens[key as TokenKey] ?? t.tokens[OPTIONAL_FALLBACK[key as keyof typeof OPTIONAL_FALLBACK]];
  const c = parseColor(v);
  if (!c) throw new Error(`${t.id}: no colour for ${key}`);
  return c;
}

interface Check { name: string; fg: string; bg: string; min: number; hcMin?: number }
const SURFACES = ["surface.base", "surface.raised", "surface.overlay", "surface.high"];
const CHECKS: Check[] = [
  ...SURFACES.flatMap((s) => [
    { name: "primary text", fg: "text.primary", bg: s, min: 4.5, hcMin: 7 },
    { name: "strong text", fg: "text.strong", bg: s, min: 4.5, hcMin: 7 },
    { name: "secondary text", fg: "text.secondary", bg: s, min: 4.5, hcMin: 7 },
  ]),
  { name: "primary text on hover row", fg: "text.primary", bg: "list.hover", min: 4.5, hcMin: 7 },
  { name: "secondary text on hover row", fg: "text.secondary", bg: "list.hover", min: 4.5 },
  // accent.gradFrom/gradTo and chat.userBubbleTo are deprecated (design system D8): the app paints accent.base and chat.userBubbleFrom as solid colours.
  { name: "text on accent (selected)", fg: "text.onAccent", bg: "accent.base", min: 4.5 },
  { name: "text on danger button", fg: "text.onSolid", bg: "status.dangerSolid", min: 4.5 },
  ...["status.ok", "status.warn", "status.bad", "status.info", "accent.base", "accent.alt", "text.link"].flatMap((f) => [
    { name: `${f} as text`, fg: f, bg: "surface.base", min: 4.5 },
    { name: `${f} as text`, fg: f, bg: "surface.raised", min: 4.5 },
  ]),
  { name: "user bubble text (start)", fg: "chat.userFg", bg: "chat.userBubbleFrom", min: 4.5 },
  { name: "terminal text", fg: "terminal.fg", bg: "terminal.bg", min: 4.5, hcMin: 7 },
  { name: "status bar text", fg: "statusBar.fg", bg: "statusBar.bg", min: 4.5 },
  { name: "activity bar icons", fg: "activityBar.fg", bg: "activityBar.bg", min: 3 },
  // control boundary (design system 3.1): inputs, checkboxes and switches must be seen against the surface they sit on
  ...["surface.base", "surface.raised", "surface.overlay"].map((bg) => ({ name: "input border", fg: "input.border", bg, min: 3 })),
  { name: "focus ring vs page", fg: "focus.border", bg: "surface.base", min: 3 },
  { name: "focus ring vs panel", fg: "focus.border", bg: "surface.raised", min: 3 },
  ...["pptx", "docx", "xlsx", "pdf", "image", "code", "md"].map((k) => ({ name: `file-type icon ${k}`, fg: `kind.${k}`, bg: "surface.raised", min: 3 })),
  ...["kw", "str", "com", "num", "fn", "type", "attr", "var", "add", "del"].flatMap((k) => [
    { name: `syntax ${k}`, fg: `syntax.${k}`, bg: "code.bg", min: 4.5 },
  ]),
  { name: "syntax comments on code header", fg: "syntax.com", bg: "code.head", min: 3 },
];
const HC_ONLY: Check[] = [
  { name: "default border", fg: "border.default", bg: "surface.base", min: 3 },
  { name: "strong border", fg: "border.strong", bg: "surface.base", min: 7 },
  { name: "subtle border", fg: "border.subtle", bg: "surface.base", min: 3 },
];

function table(rows: { theme: string; name: string; fg: string; bg: string; ratio: number; need: number }[]) {
  const w = (s: string, n: number) => s.padEnd(n);
  return "\n" + [w("theme", 22) + w("pair", 52) + w("ratio", 8) + "need", ...rows.map((r) => w(r.theme, 22) + w(`${r.name} (${r.fg} on ${r.bg})`, 52) + w(r.ratio.toFixed(2), 8) + r.need)].join("\n");
}

describe("built-in themes", () => {
  it("ships the six themes with unique ids", () => {
    expect(BUILTIN_THEMES.map((t) => t.id)).toEqual(["coatcard-dark", "coatcard-light", "dark-modern-like", "solarized-dark-like", "monokai-like", "high-contrast"]);
    expect(new Set(BUILTIN_THEMES.map((t) => t.id)).size).toBe(6);
  });
  it("every built-in sets every required token", () => {
    for (const t of BUILTIN_THEMES) expect(REQUIRED_TOKENS.filter((k) => !t.tokens[k]), t.id).toEqual([]);
  });
  it("meets WCAG AA contrast (HC: 7:1 for main text) on key pairs", () => {
    const failures: { theme: string; name: string; fg: string; bg: string; ratio: number; need: number }[] = [];
    for (const t of BUILTIN_THEMES) {
      const list = t.type === "hc" ? [...CHECKS, ...HC_ONLY] : CHECKS;
      for (const c of list) {
        const need = t.type === "hc" && c.hcMin ? c.hcMin : c.min;
        const base = tok(t, "surface.base");
        const ratio = contrast(tok(t, c.fg), tok(t, c.bg), base);
        if (ratio < need) failures.push({ theme: t.id, name: c.name, fg: c.fg, bg: c.bg, ratio, need });
      }
    }
    expect(failures, table(failures)).toEqual([]);
  });
});

describe("tokens.css defaults", () => {
  const css = read("styles/tokens.css");
  it("the --t-* defaults equal coatcard-dark.json (so first paint matches before any theme is applied)", () => {
    const dark = BUILTIN_THEMES.find((t) => t.id === "coatcard-dark")!;
    const root = /\/\* -+ Layer 1[^]*?\n:root \{([^]*?)\n\}/.exec(css)![1]!;
    const declared = new Map<string, string>();
    for (const m of root.matchAll(/(--t-[A-Za-z0-9-]+):\s*([^;]+);/g)) declared.set(m[1]!, m[2]!.trim());
    for (const key of REQUIRED_TOKENS) {
      const got = declared.get(tokenVar(key));
      expect(got, `${tokenVar(key)} missing in tokens.css`).toBeTruthy();
      expect(toHex(parseColor(got)!), tokenVar(key)).toBe(toHex(parseColor(dark.tokens[key])!));
    }
  });
  it("optional token fallbacks in CSS match OPTIONAL_FALLBACK", () => {
    const cssVar = (k: string) => ({ "surface.base": "--bg", "surface.raised": "--panel", "text.secondary": "--dim", "border.strong": "--border-strong", "accent.base": "--accent", "code.bg": "--code-bg", "text.primary": "--fg" })[k]!;
    for (const k of OPTIONAL_TOKENS) {
      const re = new RegExp(`var\\(${tokenVar(k)},\\s*var\\((--[a-z0-9-]+)\\)\\)`);
      const m = re.exec(css);
      expect(m, `${k} default in tokens.css`).toBeTruthy();
      expect(m![1], k).toBe(cssVar(OPTIONAL_FALLBACK[k]));
    }
  });
  it("every built-in sets input.border explicitly (3:1 control boundary, not the decorative border.strong fallback)", () => {
    for (const t of BUILTIN_THEMES) expect(t.tokens["input.border"], t.id).toBeTruthy();
    const dark = BUILTIN_THEMES.find((t) => t.id === "coatcard-dark")!, light = BUILTIN_THEMES.find((t) => t.id === "coatcard-light")!;
    expect(dark.tokens["input.border"]).toBe("#9ba7c7"); // secondary text tone gives the control boundary 3:1 contrast
    expect(light.tokens["input.border"]).toBe("#55607f");
  });
  it("deprecated gradient tokens stay in the schema so old user themes still validate", () => {
    for (const k of DEPRECATED_TOKENS) expect((REQUIRED_TOKENS as readonly string[]).includes(k), k).toBe(true);
  });
  it("no token the app retired is still a gradient or glow: the deprecated aliases are flat", () => {
    for (const name of ["--grad", "--grad-hover", "--glass", "--glass-strong", "--glow", "--glow-soft", "--shadow-1", "--user-bubble"]) {
      const m = new RegExp(`(?:^|[\\s;{])${name}:\\s*([^;]+);`).exec(css);
      expect(m, name).toBeTruthy();
      expect(/rgba?\(|#[0-9a-f]{3,8}\b/i.test(m![1]!), `${name}: ${m![1]}`).toBe(false);
    }
  });
  it("component CSS never names the --t- layer directly", () => {
    for (const f of ["chat", "features", "extensions", "layout", "modes", "math", "markdown", "email", "pages", "motion", "appearance"]) {
      expect(/var\(--t-(?!fast|base|slow)/.test(read(`styles/${f}.css`)), f).toBe(false);
    }
  });
});

/** sRGB mix like CSS color-mix(in srgb, a pct%, b). */
const mix = (a: Rgba, pct: number, b: Rgba): Rgba => ({ r: a.r * pct + b.r * (1 - pct), g: a.g * pct + b.g * (1 - pct), b: a.b * pct + b.b * (1 - pct), a: 1 });

describe("chip tone recipe (design system 3.2)", () => {
  const css = read("styles/tokens.css");
  const pct = (re: RegExp) => Number(re.exec(css)![1]) / 100;
  const recipe: Record<string, { fill: number; fg: number }> = {
    dark: { fill: pct(/--tone-fill-pct:\s*(\d+)%; --tone-fg-pct:\s*100%; \/\* chip recipe/), fg: 1 },
    light: { fill: pct(/\[data-theme="light"\][^}]*--tone-fill-pct:\s*(\d+)%/), fg: pct(/\[data-theme="light"\][^}]*--tone-fg-pct:\s*(\d+)%/) },
    hc: { fill: pct(/\[data-theme="hc"\][^}]*--tone-fill-pct:\s*(\d+)%/), fg: pct(/\[data-theme="hc"\][^}]*--tone-fg-pct:\s*(\d+)%/) },
  };
  it("tokens.css carries the documented per-brightness strengths", () => {
    expect(recipe).toEqual({ dark: { fill: 0.14, fg: 1 }, light: { fill: 0.1, fg: 0.75 }, hc: { fill: 0, fg: 1 } });
  });
  it("tinted chip text is >= 4.5:1 on its tint for ok, warn, bad, info and accent in every built-in theme", () => {
    const rows: { theme: string; tone: string; ratio: number }[] = [];
    for (const t of BUILTIN_THEMES) {
      const r = recipe[t.type]!, panel = tok(t, "surface.raised"), fg = tok(t, "text.primary");
      for (const k of ["status.ok", "status.warn", "status.bad", "status.info", "accent.base"]) {
        const tone = tok(t, k);
        const fill = mix(tone, r.fill, panel), text = mix(tone, r.fg, fg);
        rows.push({ theme: t.id, tone: k, ratio: contrast(over(text, fill), fill) });
      }
    }
    expect(rows.filter((x) => x.ratio < 4.5), JSON.stringify(rows.filter((x) => x.ratio < 4.5))).toEqual([]);
  });
});

describe("theme schema and sanitiser", () => {
  const good = () => JSON.parse(JSON.stringify(BUILTIN_THEMES[0]));
  it("accepts a built-in as JSON text and exports/imports round-trip under a new id", () => {
    expect(parseThemeJson(JSON.stringify(good())).ok).toBe(true);
    const exported = JSON.parse(exportThemeJson(good()));
    exported.id = "my-copy";
    const r = importUserTheme(JSON.stringify(exported), []);
    expect(r.ok).toBe(true);
  });
  it("accepts partial user themes and inherits the rest from the base theme of the same type", () => {
    const r = validateTheme({ id: "tiny", name: "Tiny", type: "light", tokens: { "accent.base": "#aa00cc" } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const res = resolveTheme(r.theme);
      expect(res.tokens["accent.base"]).toBe("#aa00cc");
      expect(res.tokens["surface.base"]).toBe(BUILTIN_THEMES[1]!.tokens["surface.base"]);
    }
  });
  const hostile: [string, string][] = [
    ["url()", "url(https://evil.example/x.png)"], ["var()", "var(--bg)"], ["expression", "expression(alert(1))"],
    ["semicolon injection", "#fff;} body{display:none"], ["brace", "#fff}"], ["backslash", "\\72 ed"], ["comment", "#fff/*x*/"],
    ["calc", "calc(1px + 2px)"], ["named colour", "red"], ["javascript", "javascript:alert(1)"], ["newline", "#fff\n"], ["empty", ""],
    ["huge", "#" + "f".repeat(200)], ["rgb junk", "rgb(1,2,3,4,5)"], ["color-mix", "color-mix(in srgb, red, blue)"],
  ];
  for (const [name, value] of hostile) {
    it(`rejects ${name} as a colour value`, () => {
      const t = good(); t.tokens["surface.base"] = value;
      const r = validateTheme(t);
      expect(r.ok).toBe(false);
    });
  }
  it("rejects unknown token keys, unknown top-level keys, prototype keys and bad ids", () => {
    expect(validateTheme({ ...good(), tokens: { ...good().tokens, "evil.token": "#000000" } }).ok).toBe(false);
    expect(validateTheme({ ...good(), script: "alert(1)" }).ok).toBe(false);
    expect(parseThemeJson('{"id":"proto","name":"P","type":"dark","tokens":{"__proto__":"#000000"}}').ok).toBe(false);
    for (const id of ["../x", "A B", "x", "a;b", "UPPER", ""]) expect(validateTheme({ ...good(), id }).ok, id).toBe(false);
    expect(validateTheme({ ...good(), type: "sepia" }).ok).toBe(false);
  });
  it("rejects markup in the theme name", () => {
    expect(validateTheme({ ...good(), name: "<img src=x onerror=alert(1)>" }).ok).toBe(false);
  });
  it("rejects oversize files, invalid JSON and non-objects", () => {
    const r = parseThemeJson(JSON.stringify({ ...good(), pad: "x".repeat(MAX_THEME_BYTES) }));
    expect(r.ok).toBe(false);
    expect(parseThemeJson("{not json").ok).toBe(false);
    expect(parseThemeJson("[]").ok).toBe(false);
    expect(parseThemeJson("null").ok).toBe(false);
  });
  it("does not let an import replace a built-in theme", () => {
    const r = importUserTheme(JSON.stringify(good()), []);
    expect(r.ok).toBe(false);
  });
  it("parses the supported colour syntaxes and nothing else", () => {
    expect(toHex(parseColor("#abc")!)).toBe("#aabbcc");
    expect(toHex(parseColor("rgb(255 0 0 / 50%)")!)).toBe("#ff000080");
    expect(toHex(parseColor("rgba(0, 128, 255, .5)")!)).toBe("#0080ff80");
    expect(toHex(parseColor("hsl(120, 100%, 50%)")!)).toBe("#00ff00");
    expect(parseColor("transparent")).toBeNull();
    expect(ALL_TOKENS.length).toBe(REQUIRED_TOKENS.length + OPTIONAL_TOKENS.length);
  });
});
