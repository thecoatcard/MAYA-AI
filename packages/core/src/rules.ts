import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicWriteJsonSync } from "./modes.js";

/** Persisted per-workspace permission rules: <cwd>/.coatcard/permissions.json */
export const MAX_RULE_FILE_BYTES = 32 * 1024;
export const MAX_RULES = 200;
export const MAX_PREFIX_CHARS = 80;
export const MAX_PREFIX_WORDS = 3;

export interface PrefixRule { tool: string; prefix: string }
export interface RulesData { version: 1; always: string[]; allow: PrefixRule[] }

/** Shell metacharacters that chain/redirect/substitute: a prefix rule never matches a command containing one. */
const SHELL_META = /[;&|`<>\n\r]|\$\(|\$\{|%[A-Za-z_]+%/;
/** Programs for which even "<prog> <word>" would approve arbitrary code; no prefix rule is offered or honoured. */
const NEVER_PREFIX = new Set([
  "sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "node", "python", "python3", "py", "ruby", "perl", "php", "deno", "bun", "npx", "pnpx", "bunx",
  "eval", "exec", "sudo", "su", "env", "xargs", "find", "curl", "wget", "ssh", "scp", "nc", "ncat", "start", "call", "powershell.exe", "cmd.exe", "wsl", "docker", "kubectl",
]);

const SUBCOMMANDED = new Set(["git", "npm", "pnpm", "yarn", "cargo", "go", "pip", "pip3", "make", "dotnet", "gradle", "mvn", "gh", "brew", "apt", "apt-get"]);
const RUNNERS = new Set(["npm", "pnpm", "yarn"]);
const RUN_WORDS = new Set(["run", "exec", "dlx", "x"]);

export const hasShellMeta = (command: string) => SHELL_META.test(command);

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/** True when `prefix` is an acceptable prefix rule (shape only). */
export function validPrefix(prefix: string): boolean {
  if (typeof prefix !== "string" || !prefix || prefix.length > MAX_PREFIX_CHARS || hasShellMeta(prefix)) return false;
  const w = words(prefix);
  if (w.length < 1 || w.length > MAX_PREFIX_WORDS || w.join(" ") !== prefix) return false;
  if (!w.every((x) => /^[\w@./:=+,%-]+$/.test(x))) return false;
  return !NEVER_PREFIX.has(w[0].toLowerCase().replace(/\.exe$/, ""));
}

/** First 1-2 words of a simple command ("git diff --stat" -> "git diff", "ls -la" -> "ls"); undefined when chained/unsafe. */
export function commandPrefix(command: string): string | undefined {
  if (typeof command !== "string" || !command.trim() || hasShellMeta(command)) return undefined;
  const w = words(command);
  if (!w.length) return undefined;
  const sub = w.length >= 2 && /^[a-zA-Z][\w:.-]*$/.test(w[1]);
  // `npm run build` -> "npm run build" (a bare "npm run" would approve every script)
  const three = sub && RUNNERS.has(w[0].toLowerCase()) && RUN_WORDS.has(w[1]) && w.length >= 3 && /^[\w:.-]+$/.test(w[2]) ? `${w[0]} ${w[1]} ${w[2]}` : undefined;
  if (three && validPrefix(three)) return three;
  if (sub && RUNNERS.has(w[0].toLowerCase()) && RUN_WORDS.has(w[1])) return undefined;
  const two = sub ?`${w[0]} ${w[1]}` : undefined;
  if (two && validPrefix(two)) return two;
  if (SUBCOMMANDED.has(w[0].toLowerCase())) return undefined; // "git" alone would cover push/reset/...
  return validPrefix(w[0]) ? w[0] : undefined;
}

/** Does `command` fall under `prefix`? Whole words only, and never when the command chains/redirects. */
export function matchesPrefix(command: string, prefix: string): boolean {
  if (typeof command !== "string" || hasShellMeta(command) || !validPrefix(prefix)) return false;
  const c = words(command).join(" ");
  return c === prefix || c.startsWith(prefix + " ");
}

const empty = (): RulesData => ({ version: 1, always: [], allow: [] });

/** Rule store; reads lazily, writes atomically and size-capped. Never throws on a corrupt/missing file. */
export class RuleStore {
  readonly file: string;
  private data?: RulesData;
  constructor(readonly cwd: string) { this.file = join(cwd, ".coatcard", "permissions.json"); }

  private load(): RulesData {
    if (this.data) return this.data;
    const d = empty();
    try {
      const t = readFileSync(this.file, "utf8");
      if (t.length <= MAX_RULE_FILE_BYTES) {
        const j = JSON.parse(t);
        if (Array.isArray(j?.always)) d.always = j.always.filter((x: unknown) => typeof x === "string" && /^[\w.-]{1,64}$/.test(x)).slice(0, MAX_RULES);
        if (Array.isArray(j?.allow)) d.allow = j.allow.filter((r: any) => r && typeof r.tool === "string" && /^[\w.-]{1,64}$/.test(r.tool) && validPrefix(r.prefix)).slice(0, MAX_RULES).map((r: any) => ({ tool: r.tool, prefix: r.prefix }));
      }
    } catch { /* missing or corrupt: start empty */ }
    return (this.data = d);
  }

  /** Re-read from disk on next access. */
  reload() { this.data = undefined; }

  hasAlways(tool: string): boolean { return this.load().always.includes(tool); }
  matchesCommand(tool: string, command: string): boolean { return this.load().allow.some((r) => r.tool === tool && matchesPrefix(command, r.prefix)); }
  list(): RulesData { const d = this.load(); return { version: 1, always: [...d.always], allow: d.allow.map((r) => ({ ...r })) }; }

  addAlways(tool: string): boolean {
    const d = this.load();
    if (d.always.includes(tool)) return true;
    if (!/^[\w.-]{1,64}$/.test(tool) || d.always.length >= MAX_RULES) return false;
    d.always.push(tool);
    return this.save();
  }
  addPrefix(tool: string, prefix: string): boolean {
    const d = this.load();
    if (!validPrefix(prefix) || !/^[\w.-]{1,64}$/.test(tool)) return false;
    if (d.allow.some((r) => r.tool === tool && r.prefix === prefix)) return true;
    if (d.allow.length >= MAX_RULES) return false;
    d.allow.push({ tool, prefix });
    return this.save();
  }
  private save(): boolean {
    const d = this.load();
    try {
      if (JSON.stringify(d).length > MAX_RULE_FILE_BYTES) { d.allow.pop(); return false; }
      atomicWriteJsonSync(this.file, d);
      return true;
    } catch { return false; }
  }
}

// ---- workspace containment (lexical + symlink-aware on the nearest existing ancestor) ----

const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

export function realOfExisting(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()); } catch { /* not there yet */ }
    const up = dirname(cur);
    if (up === cur) return p;
    tail.push(cur.slice(up.length).replace(/^[\\/]+/, ""));
    cur = up;
  }
}

/** True when `p` (absolute or relative to cwd) resolves to a place inside the workspace (symlinks followed). */
export function isInsideWorkspace(cwd: string, p: string): boolean {
  if (typeof p !== "string" || !p || p.includes("\0")) return false;
  const root = resolve(cwd);
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const inside = (r: string, a: string) => {
    const rel = relative(r, a);
    return same(a, r) || (!!rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
  };
  if (!inside(root, abs)) return false;
  return inside(realOfExisting(root), realOfExisting(abs));
}
