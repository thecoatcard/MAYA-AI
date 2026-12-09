import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Tool } from "./types.js";
import { userDataDir } from "./trust.js";

/**
 * Write tools must never edit extension configuration (a stored-injection path, docs/EXTENSIBILITY.md T5):
 * `.coatcard/{skills,agents,commands,mcp.json,trust.json}` (project or user data dir) and the read-only compat dirs
 * `.claude/{skills,agents,commands}`. Only the user (UI/RPC/CLI commands) changes these.
 *
 * File-path arguments are resolved (symlinks/junctions followed, case-insensitive) and checked exactly; shell commands
 * are checked by pattern, which is best-effort (the shell itself still asks for approval).
 */
export const PROTECTED_CONFIG = ["skills", "agents", "commands", "mcp.json", "trust.json", "mcp-state.json", "mcp-cache"] as const;

const COATCARD_PROT = new Set<string>(PROTECTED_CONFIG);
const CLAUDE_PROT = new Set(["skills", "agents", "commands"]);
const SKIP_KEYS = new Set(["content", "text", "body", "new_string", "old_string", "data", "html", "signature", "patch", "query", "pattern"]);
const COMMAND_KEYS = new Set(["command", "cmd", "script"]);
const COMMAND_RE = /(?:\.coatcard|\.claude)[\\/]+["']?(?:skills|agents|commands|mcp\.json|mcp-state\.json|mcp-cache|trust\.json)/i;

const segs = (p: string) => p.split(/[\\/]+/).map((s) => s.toLowerCase());

function lexicalProtected(p: string): boolean {
  const s = segs(p);
  for (let i = 0; i < s.length - 1; i++) {
    if (s[i] === ".coatcard" && COATCARD_PROT.has(s[i + 1])) return true;
    if (s[i] === ".claude" && CLAUDE_PROT.has(s[i + 1])) return true;
  }
  return false;
}

/** realpath of the deepest existing ancestor + the not-yet-existing tail (so new files under a linked dir are caught). */
function realish(abs: string): string {
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try { return tail.length ? join(realpathSync.native(cur), ...tail.reverse()) : realpathSync.native(cur); } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export function isProtectedConfigPath(p: string, cwd: string, userDir: string = userDataDir()): boolean {
  if (!p || p.includes("\0")) return false;
  const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
  const real = realish(abs);
  const ud = norm(realish(resolve(userDir)));
  const udRaw = norm(resolve(userDir));
  for (const c of [abs, real]) {
    if (lexicalProtected(c)) return true;
    const n = norm(c);
    for (const base of [ud, udRaw]) for (const name of PROTECTED_CONFIG) if (n === `${base}/${name}` || n.startsWith(`${base}/${name}/`)) return true;
  }
  return false;
}

/** The refusal reason when this call would modify protected config, else undefined. */
export function configViolation(args: unknown, cwd: string, userDir?: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (SKIP_KEYS.has(k)) continue;
    const values = Array.isArray(v) ? v.slice(0, 50) : [v];
    for (const x of values) {
      if (typeof x !== "string" || x.length > 4096) continue;
      if (COMMAND_KEYS.has(k)) {
        if (COMMAND_RE.test(x.replace(/\\\\/g, "\\"))) return x.slice(0, 120);
        continue;
      }
      if (x.includes("\n")) continue;
      if (isProtectedConfigPath(x, cwd, userDir)) return x.slice(0, 200);
    }
  }
  return undefined;
}

export interface GuardOptions { userDir?: string; env?: NodeJS.ProcessEnv }

/** Wrap every tool that can write (risk != read, per call) so it refuses to touch extension configuration. Read-only tools pass through untouched. */
export function guardConfigDirs(tools: Tool[], o: GuardOptions = {}): Tool[] {
  const userDir = o.userDir ?? userDataDir(o.env);
  return tools.map((t) => {
    if (t.risk === "read" && !t.riskFor) return t;
    return {
      ...t,
      async run(args: any, ctx) {
        let risk = t.risk;
        try { risk = t.riskFor?.(args, ctx) ?? t.risk; } catch { /* keep static risk */ }
        if (risk !== "read") {
          const bad = configViolation(args, ctx.cwd, userDir);
          if (bad) throw new Error(`Refused: "${bad}" is Coatcard extension configuration (skills, agents, MCP servers, trust). The assistant cannot modify it; the user manages it from the app's Skills page, the /skills command, or by editing the files directly.`);
        }
        return t.run(args, ctx);
      },
    } as Tool;
  });
}
