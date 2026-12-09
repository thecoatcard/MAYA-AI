/** Glob + .gitignore matching (no dependencies). Paths are always "/"-separated and relative. */

const esc = (c: string) => c.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/** Translate a glob body (no leading "!"/trailing "/") into regex source. */
function globBody(g: string): string {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const j = g.indexOf("]", i + 2);
      if (j > 0) { out += "[" + g.slice(i + 1, j).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]"; i = j; } else out += "\\[";
    } else if (c === "\\" && i + 1 < g.length) out += esc(g[++i]!);
    else out += esc(c);
  }
  return out;
}

/** Glob for tool filters: no slash => match basename at any depth; otherwise anchored to the workspace root. */
export function globToRegex(glob: string): RegExp {
  const g = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const anchored = g.includes("/");
  const body = globBody(g.replace(/^\//, ""));
  return new RegExp(anchored ? `^${body}(?:/.*)?$` : `(?:^|/)${body}$`, "i");
}

interface Rule { re: RegExp; neg: boolean; dirOnly: boolean }

export function parseGitignore(text: string): Rule[] {
  const rules: Rule[] = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    let neg = false;
    if (line.startsWith("!")) { neg = true; line = line.slice(1); }
    let dirOnly = false;
    if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
    if (!line) continue;
    const anchored = line.startsWith("/") || line.includes("/");
    const body = globBody(line.replace(/^\//, ""));
    try { rules.push({ re: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`), neg, dirOnly }); } catch { /* bad pattern: ignore */ }
  }
  return rules;
}

/** A stack of .gitignore rule sets, each scoped to the directory it was found in. */
export class IgnoreStack {
  private sets: { base: string; rules: Rule[] }[] = [];
  push(base: string, text: string): IgnoreStack {
    const n = new IgnoreStack();
    n.sets = [...this.sets];
    const rules = parseGitignore(text);
    if (rules.length) n.sets.push({ base, rules });
    return n;
  }
  ignored(rel: string, isDir: boolean): boolean {
    let res = false;
    for (const { base, rules } of this.sets) {
      const sub = base ? (rel.startsWith(base + "/") ? rel.slice(base.length + 1) : null) : rel;
      if (sub === null) continue;
      for (const r of rules) if ((!r.dirOnly || isDir) && r.re.test(sub)) res = !r.neg;
    }
    return res;
  }
}

export const IGNORED_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", ".coatcard", "outputs", ".next", ".nuxt", ".turbo", ".cache",
  "coverage", "__pycache__", ".venv", "venv", "target", ".pnpm-store", ".gradle", ".idea", "bower_components", ".parcel-cache",
]);

const IGNORED_FILE_RE = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum|npm-shrinkwrap\.json|\.DS_Store|Thumbs\.db)$/i,
  /\.(lock|min\.js|min\.css|map|log)$/i,
  /(^|\/)\.env(\..*)?$/i, // secrets
  /\.(pem|key|p12|pfx|crt|cer|der|keystore|jks)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i,
];

export function builtinIgnoredFile(rel: string): boolean {
  return IGNORED_FILE_RE.some((r) => r.test(rel));
}

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
  cs: "csharp", php: "php", scala: "scala", lua: "lua", sh: "shell", bash: "shell", zsh: "shell", ps1: "powershell", bat: "batch", cmd: "batch",
  sql: "sql", html: "html", htm: "html", css: "css", scss: "css", less: "css", vue: "vue", svelte: "svelte", graphql: "graphql", gql: "graphql", proto: "proto",
  tf: "terraform", dart: "dart", r: "r", ex: "elixir", exs: "elixir", clj: "clojure", hs: "haskell", toml: "toml", ini: "ini", gradle: "gradle",
  md: "markdown", mdx: "markdown", markdown: "markdown", txt: "text", rst: "text", json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", csv: "csv", tsv: "csv", xml: "xml",
};
const NAMED: Record<string, string> = { dockerfile: "dockerfile", makefile: "makefile", rakefile: "ruby", gemfile: "ruby" };
const DATA_LANGS = new Set(["json", "yaml", "csv", "xml"]);

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_DATA_BYTES = 64 * 1024;

/** Language for an indexable file name, or undefined when the extension is not indexable. */
export function languageOf(rel: string): string | undefined {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot > 0) return LANGS[base.slice(dot + 1).toLowerCase()];
  return NAMED[base.toLowerCase()];
}
export const isDataLanguage = (l: string) => DATA_LANGS.has(l);
