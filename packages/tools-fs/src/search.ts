import { readdir, readFile, stat, open } from "node:fs/promises";
import { isSensitivePath } from "./safety.js";
import { join, relative, sep } from "node:path";
import vm from "node:vm";
import { redactSecrets } from "./safety.js";

export const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", "out", "coverage", ".venv", "venv", "__pycache__", ".cache", ".turbo", ".svn", ".hg", "target",
]);

/** Convert a glob (supports **, *, ?, {a,b}, [abc]) to a RegExp that matches a whole forward-slash path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  let i = 0;
  let braces = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 2;
        if (glob[i] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
        continue;
      }
      re += "[^/]*"; i++; continue;
    }
    if (c === "?") { re += "[^/]"; i++; continue; }
    if (c === "{") { braces++; re += "(?:"; i++; continue; }
    if (c === "}" && braces) { braces--; re += ")"; i++; continue; }
    if (c === "," && braces) { re += "|"; i++; continue; }
    if (c === "[") {
      const e = glob.indexOf("]", i + 1);
      if (e > 0) { re += glob.slice(i, e + 1).replace(/\\/g, "\\\\"); i = e + 1; continue; }
    }
    re += c.replace(/[.+^$()|\\/]/g, (m) => (m === "/" ? "/" : "\\" + m));
    i++;
  }
  return new RegExp(`^${re}$`);
}

interface IgnoreRule { base: string; re: RegExp; dirOnly: boolean }

function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/") || line.includes("/");
    line = line.replace(/^\//, "");
    const g = globToRegExp(line).source.slice(1, -1);
    rules.push({ base, dirOnly, re: new RegExp(anchored ? `^${g}$` : `(?:^|/)${g}$`) });
  }
  return rules;
}

const ignored = (rules: IgnoreRule[], rel: string, isDir: boolean): boolean =>
  rules.some((r) => (!r.dirOnly || isDir) && r.re.test(r.base ? rel.slice(r.base.length + 1) : rel) && (r.base === "" || rel.startsWith(r.base + "/")));

export interface WalkOptions {
  root: string;
  /** Skip default ignore dirs and .gitignore matches. */
  useIgnores?: boolean;
  maxFiles?: number;
  deadline?: number;
}

/** Walk files under root (no symlink following). Yields [absolute path, forward-slash path relative to root]. */
export async function* walkFiles(o: WalkOptions): AsyncGenerator<[string, string]> {
  const useIgnores = o.useIgnores ?? true;
  let count = 0;
  const stack: { dir: string; rel: string; rules: IgnoreRule[] }[] = [{ dir: o.root, rel: "", rules: [] }];
  while (stack.length) {
    const { dir, rel, rules: inherited } = stack.pop()!;
    if (o.deadline && Date.now() > o.deadline) return;
    let rules = inherited;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    if (useIgnores && entries.some((e) => e.name === ".gitignore" && e.isFile())) {
      try { rules = [...rules, ...parseGitignore(await readFile(join(dir, ".gitignore"), "utf8"), rel)]; } catch { /* ignore */ }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    const dirs: typeof stack = [];
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (useIgnores && (DEFAULT_IGNORE_DIRS.has(e.name) || ignored(rules, r, true))) continue;
        dirs.push({ dir: join(dir, e.name), rel: r, rules });
      } else if (e.isFile()) {
        if (useIgnores && ignored(rules, r, false)) continue;
        if (o.maxFiles && ++count > o.maxFiles) return;
        yield [join(dir, e.name), r];
      }
    }
    for (const d of dirs.reverse()) stack.push(d);
  }
}

// ------------------------------------------------------------------ grep

export interface GrepOptions {
  pattern: string;
  /** Absolute real path of a file or directory. */
  target: string;
  /** Root for relative output paths. */
  cwd: string;
  glob?: string;
  ignoreCase?: boolean;
  maxResults: number;
}

const MAX_PATTERN = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_SHOW = 300;
const MAX_TOTAL_CHARS = 30_000;
const SEARCH_BUDGET_MS = 15_000;
const REGEX_BUDGET_MS = 2_000;

export function validatePattern(pattern: string, ignoreCase: boolean): void {
  if (!pattern) throw new Error("Empty pattern");
  if (pattern.length > MAX_PATTERN) throw new Error(`Pattern too long (max ${MAX_PATTERN} chars)`);
  try { new RegExp(pattern, ignoreCase ? "i" : ""); } catch (e: any) { throw new Error(`Invalid regex: ${e.message}`); }
  // nested quantifiers like (a+)+ / (.*)* are the classic catastrophic-backtracking shapes
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) throw new Error("Pattern rejected: nested quantifiers can backtrack catastrophically; simplify it");
}

/** Run the regex over lines inside a vm context so a pathological pattern is interrupted by a timeout. */
function matchLines(lines: string[], pattern: string, flags: string): number[] {
  const ctx = vm.createContext({ lines, pattern, flags });
  return new vm.Script(
    "const re = new RegExp(pattern, flags); const out = []; for (let i = 0; i < lines.length; i++) { if (re.test(lines[i])) out.push(i); } out;",
  ).runInContext(ctx, { timeout: REGEX_BUDGET_MS }) as number[];
}

export async function grepFiles(o: GrepOptions): Promise<string> {
  validatePattern(o.pattern, !!o.ignoreCase);
  const flags = o.ignoreCase ? "i" : "";
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const globRe = o.glob ? globToRegExp(o.glob.replace(/\\/g, "/")) : null;
  const globBase = o.glob && !o.glob.includes("/");
  const out: string[] = [];
  let chars = 0, matches = 0, files = 0, truncated = "", scanned = 0;

  const st = await stat(o.target);
  const list: AsyncIterable<[string, string]> | [string, string][] = st.isDirectory()
    ? walkFiles({ root: o.target, maxFiles: 50_000, deadline })
    : [[o.target, relative(o.cwd, o.target).split(sep).join("/")]];

  for await (const [abs, relInRoot] of list as AsyncIterable<[string, string]>) {
    if (isSensitivePath(abs) || isSensitivePath(relInRoot)) continue;
    if (Date.now() > deadline) { truncated = "search time limit reached"; break; }
    if (globRe && st.isDirectory()) {
      const base = relInRoot.slice(relInRoot.lastIndexOf("/") + 1);
      if (!globRe.test(globBase ? base : relInRoot)) continue;
    }
    let size: number;
    try { size = (await stat(abs)).size; } catch { continue; }
    if (size > MAX_FILE_BYTES || size === 0) continue;
    let text: string;
    try {
      const fh = await open(abs, "r");
      try {
        const head = Buffer.alloc(Math.min(4096, size));
        await fh.read(head, 0, head.length, 0);
        if (head.includes(0)) continue;
      } finally { await fh.close(); }
      text = await readFile(abs, "utf8");
    } catch { continue; }
    scanned++;
    const lines = text.split(/\r?\n/);
    let hits: number[];
    try { hits = matchLines(lines, o.pattern, flags); } catch (e: any) {
      throw new Error(/timed out/i.test(String(e?.message)) ? "Pattern too slow (regex time limit hit); simplify it" : String(e?.message ?? e));
    }
    if (!hits.length) continue;
    files++;
    const shown = (st.isDirectory() ? relative(o.cwd, abs) : relative(o.cwd, abs)).split(sep).join("/");
    for (const i of hits) {
      if (matches >= o.maxResults) { truncated = `reached max_results (${o.maxResults})`; break; }
      let line = lines[i].trim();
      if (line.length > MAX_LINE_SHOW) line = line.slice(0, MAX_LINE_SHOW) + "...";
      const row = `${shown}:${i + 1}: ${line}`;
      chars += row.length + 1;
      if (chars > MAX_TOTAL_CHARS) { truncated = "output size limit reached"; break; }
      out.push(row);
      matches++;
    }
    if (truncated) break;
  }
  let res = out.length ? out.join("\n") : "(no matches)";
  if (truncated) res += `\n[truncated: ${truncated}; narrow the pattern, path or glob]`;
  res += `\n[${matches} match(es) in ${files} file(s); ${scanned} file(s) scanned]`;
  return redactSecrets(res);
}
