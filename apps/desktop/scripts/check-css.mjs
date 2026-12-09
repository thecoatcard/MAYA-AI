// CSS token guard (two parts).
//  1. STRICT: fails on NEW hard-coded colour literals (#hex, rgb(), rgba(), hsl(), hsla()) outside the theme definition files. Colours must
//     come from theme tokens (styles/tokens.css, src/themes/*.json). Known exceptions are listed in ALLOW below and may only shrink.
//  2. RATCHET: counts decoration and off-scale values per rule and per CSS file and compares them with scripts/baselines/css.json.
//     The check fails only when a count GROWS (per file, or per rule for the theme-file group). Counts going down never fail.
//       node scripts/check-css.mjs                       (from apps/desktop; exit 1 on violations)
//       node scripts/check-css.mjs --update-baseline     (rewrite the baseline to the current counts; refuses to RAISE any count)
//       node scripts/check-css.mjs --update-baseline --allow-growth   (only for a reviewed, justified increase, e.g. a new file)
//     The baseline should only ever go down: after a cleanup, run --update-baseline and commit the smaller file.
// Ratchet rules (CSS files under src/, comments stripped): gradient, backdrop-filter, text-shadow, box-shadow (count only), important,
//   duration-literal (ms/s literal inside transition/animation), off-scale-px (padding/margin/gap/radius/font-size px not on the scale).
//   duration-literal and off-scale-px are not counted in styles/theme.css or styles/tokens.css (that is where the scales are defined).
//   styles/theme.css, tokens.css and base.css are compared as ONE group so a split of theme.css into tokens.css/base.css never counts as growth.
// Colours allowed in: mock/ fixtures, styles/theme.css, styles/tokens.css, src/themes/**, src/lib/theme/** (parser, tests), *.test.ts.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const THEME_FILES = [/^mock\//,/^styles\/theme\.css$/, /^styles\/tokens\.css$/, /^themes\//, /^lib\/theme\//, /\.test\.tsx?$/];
const ALLOW = {
  // Email HTML is rendered in a sandboxed iframe on a deliberately white canvas, independent of the app theme.
  "lib/emailPreview.ts": 2,
  // Email "accent" swatches are user-facing data (what the sent mail will look like), not UI chrome.
  "lib/emailRevise.ts": 4,
  // <input type="color"> requires a #rrggbb value; this is its neutral initial value.
  "components/EmailRevisePanel.tsx": 1,
};
const LITERAL = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\(/g;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(css|tsx?|html)$/.test(name)) yield p;
  }
}
const strip = (file, text) => (file.endsWith(".css") ? text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")) : text);

export function scan() {
  const found = [];
  for (const file of walk(root)) {
    const rel = relative(root, file).split(sep).join("/");
    if (THEME_FILES.some((re) => re.test(rel))) continue;
    const text = strip(file, readFileSync(file, "utf8"));
    const lines = text.split("\n");
    const hits = [];
    lines.forEach((line, i) => {
      // ignore HTML entities / anchors / issue refs in prose: only look at lines that are not pure comments
      if (/^\s*(\/\/|\/\*|\*)/.test(line)) return;
      for (const m of line.matchAll(LITERAL)) hits.push({ line: i + 1, text: m[0] });
    });
    if (hits.length > (ALLOW[rel] ?? 0)) found.push({ rel, hits, allowed: ALLOW[rel] ?? 0 });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Ratchet
// ---------------------------------------------------------------------------------------------------------------------------------
const BASELINE = join(dirname(fileURLToPath(import.meta.url)), "baselines", "css.json");
const SCALE_FILES = [/^styles\/theme\.css$/, /^styles\/tokens\.css$/];
const GROUPS = [{ name: "styles/{theme,tokens,base}.css", members: ["styles/theme.css", "styles/tokens.css", "styles/base.css"] }];
const SPACING = new Set([0, 2, 4, 6, 8, 12, 16, 24, 32, 40, 48]);
const RADII = new Set([0, 4, 6, 8, 12, 999]);
const FONTS = new Set([11, 12, 13, 14, 16, 20, 24]);
export const RULES = ["gradient", "backdrop-filter", "text-shadow", "box-shadow", "important", "duration-literal", "off-scale-px"];
const spacingProp = /^(padding|margin)(-[a-z]+)*$|^(row-|column-)?gap$/;
const radiusProp = /^border(-[a-z]+)*-radius$/;
const PX = /(-?\d*\.?\d+)px\b/g;

function countFile(text, rel) {
  const c = Object.fromEntries(RULES.map((r) => [r, 0]));
  const scaleFile = SCALE_FILES.some((re) => re.test(rel));
  for (const line of text.split("\n")) {
    c.gradient += (line.match(/gradient\(/g) ?? []).length;
    c["backdrop-filter"] += (line.match(/backdrop-filter\s*:/g) ?? []).length;
    c["text-shadow"] += (line.match(/text-shadow\s*:/g) ?? []).length;
    c["box-shadow"] += (line.match(/(?<![-\w])box-shadow\s*:/g) ?? []).length;
    c.important += (line.match(/!important/g) ?? []).length;
    if (scaleFile) continue;
    for (const d of line.matchAll(/(?:^|[;{\s])([a-z-]+)\s*:\s*([^;{}]+)/g)) {
      const prop = d[1], val = d[2];
      if (prop.startsWith("--")) continue;
      const bare = val.replace(/var\([^)]*\)/g, "");
      if (/^(transition|animation)(-duration|-delay)?$/.test(prop)) c["duration-literal"] += (bare.match(/(?<![\w.-])\d*\.?\d+m?s\b/g) ?? []).length;
      const set = spacingProp.test(prop) ? SPACING : radiusProp.test(prop) ? RADII : prop === "font-size" ? FONTS : null;
      if (set) for (const m of bare.matchAll(PX)) if (!set.has(Math.abs(parseFloat(m[1])))) c["off-scale-px"]++;
    }
  }
  return c;
}

/** { "styles/x.css": { rule: n } } for every CSS file with at least one count. */
export function ratchetCounts() {
  const files = {};
  for (const file of walk(root)) {
    if (!file.endsWith(".css")) continue;
    const rel = relative(root, file).split(sep).join("/");
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    const c = countFile(text, rel);
    if (Object.values(c).some((n) => n > 0)) files[rel] = c;
  }
  return files;
}
const toBaseline = (files) => { const rules = {}; for (const r of RULES) { rules[r] = {}; for (const [f, c] of Object.entries(files)) if (c[r] > 0) rules[r][f] = c[r]; } return rules; };
const groupOf = (f) => GROUPS.find((g) => g.members.includes(f))?.name ?? f;
/** Collapse files into comparison units (a group counts as one unit). */
function units(rule, rules) { const u = {}; for (const [f, n] of Object.entries(rules[rule] ?? {})) u[groupOf(f)] = (u[groupOf(f)] ?? 0) + n; return u; }
function growth(now, base) {
  const bad = [];
  for (const r of RULES) { const a = units(r, now), b = units(r, base); for (const [u, n] of Object.entries(a)) if (n > (b[u] ?? 0)) bad.push({ rule: r, unit: u, now: n, was: b[u] ?? 0 }); }
  return bad;
}
function printTable(now, base) {
  const total = (rules, r) => Object.values(rules[r] ?? {}).reduce((a, b) => a + b, 0);
  console.log("check-css ratchet (count now / baseline; only growth fails):");
  console.log("  " + "rule".padEnd(18) + "now".padStart(7) + "base".padStart(7) + "delta".padStart(7) + "  files");
  for (const r of RULES) { const n = total(now, r), b = total(base, r); console.log("  " + r.padEnd(18) + String(n).padStart(7) + String(b).padStart(7) + String(n - b > 0 ? "+" + (n - b) : n - b).padStart(7) + "  " + Object.keys(now[r]).length); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let code = 0;
  // 1. strict colour rule
  const bad = scan();
  if (bad.length === 0) console.log("check-css: ok, no hard-coded colour literals outside theme files");
  for (const b of bad) {
    console.error(`FAIL ${b.rel}: ${b.hits.length} colour literal(s), ${b.allowed} allowed`);
    for (const h of b.hits) console.error(`  line ${h.line}: ${h.text}`);
  }
  if (bad.length) { console.error("Use a theme token (var(--accent), var(--bad), color-mix(...)) or add a justified entry to ALLOW in scripts/check-css.mjs."); code = 1; }

  // 2. ratchet
  const now = toBaseline(ratchetCounts());
  const update = process.argv.includes("--update-baseline");
  let base = null;
  try { base = JSON.parse(readFileSync(BASELINE, "utf8")).rules; } catch { /* missing */ }
  if (update) {
    const grew = base ? growth(now, base) : [];
    if (grew.length && !process.argv.includes("--allow-growth")) {
      console.error("check-css: refusing to raise the baseline (it should only go down). Growth:");
      for (const g of grew) console.error(`  ${g.rule} in ${g.unit}: ${g.was} -> ${g.now}`);
      console.error("Fix the new occurrences, or pass --allow-growth for a reviewed exception.");
      process.exit(1);
    }
    mkdirSync(dirname(BASELINE), { recursive: true });
    writeFileSync(BASELINE, JSON.stringify({ note: "Per-rule per-file counts for scripts/check-css.mjs. Counts may only go down. Rewrite with: node scripts/check-css.mjs --update-baseline", rules: now }, null, 1) + "\n");
    printTable(now, now); console.log("check-css: baseline written to scripts/baselines/css.json");
    process.exit(code);
  }
  if (!base) { console.error("check-css: no baseline at scripts/baselines/css.json; run --update-baseline"); process.exit(1); }
  printTable(now, base);
  const grew = growth(now, base);
  if (grew.length === 0) console.log("check-css ratchet: ok, no count grew");
  else {
    console.error("\ncheck-css ratchet: FAIL, these counts grew:");
    for (const g of grew) console.error(`  ${g.rule} in ${g.unit}: ${g.was} -> ${g.now}`);
    console.error("Use tokens (var(--s-*), var(--r-*), var(--fs-*), var(--dur-*)) and remove decoration instead of adding it.");
    code = 1;
  }
  process.exit(code);
}
