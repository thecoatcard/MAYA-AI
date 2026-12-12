/**
 * Slash commands: the built-in list, custom commands (`.coatcard/commands/**.md`), and expansion.
 *
 * Custom commands are UNTRUSTED TEXT that only produce a prompt the user explicitly typed `/name` for. They cannot widen
 * tools or permissions (`allowed-tools`, `model`, `hooks`... are parsed and ignored, reported in `ignored`), never auto-run,
 * and `!`cmd`` is NOT executed during expansion: the command is left visible in the prompt and listed in `shellCommands`
 * so the model runs it through the normal permission-gated bash tool (or the host may run it under its permission mode).
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseFrontmatter, userDataDir, type DecodedImage } from "@coatcard/core";
import { expandMentions, type MentionContext, type MentionMeta } from "./mentions.js";

export const COMMAND_LIMITS = { files: 300, fileBytes: 32 * 1024, depth: 4, argsBytes: 8 * 1024 } as const;

export type CommandSurface = "cli" | "desktop" | "both";
export interface BuiltinCommand { name: string; description: string; argumentHint?: string; surface: CommandSurface; aliases?: string[] }

/** The real built-in list. `surface` says where it is implemented (the desktop handles only a minimal, safe subset in chat). */
export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = [
  { name: "help", description: "List commands", surface: "both" },
  { name: "clear", description: "Start a fresh session", surface: "both", aliases: ["new"] },
  { name: "new", description: "Start a fresh session (alias of /clear)", surface: "desktop" },
  { name: "mode", description: "Permission mode: manual | auto-edit | allow-all | plan", argumentHint: "[manual|auto-edit|allow-all|plan]", surface: "both" },
  { name: "undo", description: "Restore the files changed by the latest turn (asks first)", surface: "both" },
  { name: "checkpoints", description: "List saved checkpoints", surface: "both" },
  { name: "project", description: "Show the project context the model sees", argumentHint: "[refresh]", surface: "cli" },
  { name: "memory", description: "List, add or forget saved memories", argumentHint: "[add <text> | forget <id>]", surface: "cli" },
  { name: "skills", description: "List and manage skills", argumentHint: "[show|enable|disable <name>]", surface: "cli" },
  { name: "skill", description: "Run a skill for this request", argumentHint: "<name> [task]", surface: "cli" },
  { name: "mcp", description: "List and manage MCP servers", argumentHint: "[show|tools|enable|disable <server>]", surface: "cli" },
  { name: "agents", description: "List and manage custom agents", argumentHint: "[show|enable|disable|new <name>]", surface: "cli" },
  { name: "agent", description: "Run a custom agent on a task", argumentHint: "<name> <task>", surface: "cli" },
  { name: "todos", description: "Show the current task list", surface: "cli" },
  { name: "sessions", description: "List saved sessions", surface: "cli" },
  { name: "resume", description: "Continue the latest session in this folder", argumentHint: "[id]", surface: "cli" },
  { name: "exit", description: "Quit", surface: "cli" },
];

export type CommandSource = "project" | "user" | "project-claude" | "user-claude";

export interface CustomCommand {
  /** `frontend:component` for `frontend/component.md`. */
  name: string;
  description: string;
  argumentHint?: string;
  source: CommandSource;
  file: string;
  /** Template (frontmatter stripped). */
  body: string;
  /** Frontmatter keys that exist in Claude Code but are ignored here (never grant tools/permissions). */
  ignored: string[];
}

export interface CommandScan { commands: CustomCommand[]; warnings: string[] }

const NAME_SEG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const IGNORED_KEYS = new Set(["allowed-tools", "disallowed-tools", "model", "effort", "context", "agent", "hooks", "shell", "disable-model-invocation", "background", "arguments"]);

export function claudeCommandsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|1|true|yes)$/i.test((env.COATCARD_CLAUDE_SKILLS ?? "").trim());
}

export interface CommandScanOptions { cwd: string; userDir?: string; home?: string; env?: NodeJS.ProcessEnv }

export function commandRoots(o: CommandScanOptions): { source: CommandSource; dir: string }[] {
  const env = o.env ?? process.env;
  const userDir = o.userDir ?? userDataDir(env);
  const home = o.home ?? homedir();
  const roots: { source: CommandSource; dir: string }[] = [
    { source: "user", dir: join(userDir, "commands") },
    { source: "project", dir: join(o.cwd, ".coatcard", "commands") },
  ];
  if (claudeCommandsOn(env)) roots.push({ source: "user-claude", dir: join(home, ".claude", "commands") }, { source: "project-claude", dir: join(o.cwd, ".claude", "commands") });
  return roots; // earlier wins on a name clash (user beats project, native beats Claude compat), like Claude Code's personal > project
}

function walk(dir: string, prefix: string[], depth: number, out: { rel: string[]; file: string }[], warnings: string[]) {
  if (depth > COMMAND_LIMITS.depth || out.length >= COMMAND_LIMITS.files) return;
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return; }
  for (const n of names) {
    if (out.length >= COMMAND_LIMITS.files) { warnings.push(`Only the first ${COMMAND_LIMITS.files} command files are read.`); return; }
    const p = join(dir, n);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) { warnings.push(`${n}: symlinks are not followed`); continue; }
    if (st.isDirectory()) { walk(p, [...prefix, n], depth + 1, out, warnings); continue; }
    if (st.isFile() && n.toLowerCase().endsWith(".md")) out.push({ rel: [...prefix, n.slice(0, -3)], file: p });
  }
}

export function scanCommands(o: CommandScanOptions): CommandScan {
  const commands: CustomCommand[] = [];
  const warnings: string[] = [];
  const claimed = new Set<string>();
  for (const root of commandRoots(o)) {
    const found: { rel: string[]; file: string }[] = [];
    walk(root.dir, [], 0, found, warnings);
    for (const f of found) {
      if (!f.rel.every((s) => NAME_SEG.test(s))) { warnings.push(`${f.rel.join("/")}: invalid command name (letters, digits, - _ . only); skipped`); continue; }
      const name = f.rel.join(":");
      if (claimed.has(name)) { warnings.push(`/${name} (${root.source}) is shadowed by a higher-priority command`); continue; }
      let text: string;
      try {
        const st = lstatSync(f.file);
        if (st.size > COMMAND_LIMITS.fileBytes) { warnings.push(`/${name}: file larger than ${COMMAND_LIMITS.fileBytes / 1024} KB; skipped`); continue; }
        text = readFileSync(f.file, "utf8");
      } catch { continue; }
      let data: Record<string, unknown> = {};
      let body = text;
      try { const fm = parseFrontmatter(text); data = fm.data; body = fm.body; } catch (e) {
        warnings.push(`/${name}: frontmatter ignored (${(e as Error).message.slice(0, 100)})`);
        body = text.replace(/^---[\s\S]*?\n---\r?\n?/, "");
      }
      const hint = Array.isArray(data["argument-hint"]) ? `[${(data["argument-hint"] as unknown[]).join(", ")}]` : undefined;
      const str = (k: string) => (k === "argument-hint" && hint ? hint : typeof data[k] === "string" && (data[k] as string).trim() ? (data[k] as string).trim() : undefined);
      const firstLine = body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
      claimed.add(name);
      commands.push({
        name,
        description: (str("description") ?? firstLine).slice(0, 200),
        ...(str("argument-hint") ? { argumentHint: str("argument-hint")!.slice(0, 80) } : {}),
        source: root.source,
        file: f.file,
        body,
        ignored: Object.keys(data).filter((k) => IGNORED_KEYS.has(k)),
      });
    }
  }
  return { commands, warnings };
}

// ---------------------------------------------------------------- argument substitution

/** Shell-style split: whitespace separated, "double" and 'single' quotes group. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, "$1") : m[2] ?? m[3]);
  return out;
}

/**
 * `$ARGUMENTS` (everything), `$ARGUMENTS[N]` (0-based, as in Claude Code), `$1`..`$9` (1-based, the classic Claude Code form;
 * newer Claude Code docs use 0-based `$0`: we deliberately keep `$1` = first), `\$` = literal dollar. One pass: inserted
 * values are never re-expanded. When nothing consumed the arguments they are appended as `ARGUMENTS: ...`.
 */
export function substituteArgs(body: string, args: string): string {
  const parts = splitArgs(args);
  let used = false;
  const out = body.replace(/\\\$|\$ARGUMENTS\[(\d{1,2})\]|\$ARGUMENTS\b|\$([1-9])(?!\d)/g, (m, idx, pos) => {
    if (m === "\\$") return "$";
    used = true;
    if (m === "$ARGUMENTS") return args;
    if (idx !== undefined) return parts[Number(idx)] ?? "";
    return parts[Number(pos) - 1] ?? "";
  });
  return !used && args.trim() ? `${out.replace(/\s+$/, "")}\n\nARGUMENTS: ${args}` : out;
}

const BANG_INLINE = /(^|\s)!`([^`\n]+)`/g;
const BANG_FENCE = /^```!\s*\n([\s\S]*?)\n```[ \t]*$/gm;

export interface ExpandedCommand {
  prompt: string;
  warnings: string[];
  mentions: MentionMeta[];
  images: DecodedImage[];
  /** `!` shell commands found in the template, NOT executed. The prompt tells the model to run them via the bash tool. */
  shellCommands: string[];
  ignored: string[];
}

/** Expand a custom command: arguments, `!` markers (not executed), then @mentions (files/dirs/agents) in the final text. */
export async function expandCommand(cmd: CustomCommand, args: string, ctx: MentionContext): Promise<ExpandedCommand> {
  const warnings: string[] = [];
  if (Buffer.byteLength(args) > COMMAND_LIMITS.argsBytes) { args = args.slice(0, COMMAND_LIMITS.argsBytes); warnings.push(`Arguments were cut to ${COMMAND_LIMITS.argsBytes / 1024} KB.`); }
  let text = substituteArgs(cmd.body, args);
  const shellCommands: string[] = [];
  text = text.replace(BANG_FENCE, (_m, c: string) => { shellCommands.push(c.trim()); return `[shell command to run: ${c.trim().split("\n").join(" ; ")}]`; });
  text = text.replace(BANG_INLINE, (_m, pre: string, c: string) => { shellCommands.push(c.trim()); return `${pre}[shell command to run: \`${c.trim()}\`]`; });
  if (shellCommands.length) {
    text += `\n\nThe template above marks ${shellCommands.length} shell command(s) as "[shell command to run: ...]". They have NOT been run. Run them yourself with the bash tool (the user's normal permission prompts apply; if one is refused, continue without it and say so), then use their output.`;
  }
  if (cmd.ignored.length) warnings.push(`/${cmd.name}: ignored frontmatter (${cmd.ignored.join(", ")}); commands cannot change tools or permissions.`);
  const ex = await expandMentions(text, ctx);
  return { prompt: ex.text, warnings: [...warnings, ...ex.warnings], mentions: ex.mentions, images: ex.images, shellCommands, ignored: cmd.ignored };
}

// ---------------------------------------------------------------- slash line resolution

/** Split `/name rest` (name may contain `:`). Returns undefined when the line is not a slash command. */
export function parseSlash(line: string): { name: string; args: string } | undefined {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?:\s+([\s\S]*))?$/.exec(line.trim());
  return m ? { name: m[1], args: (m[2] ?? "").trim() } : undefined;
}

export interface CommandItem {
  kind: "builtin" | "skill" | "command" | "agent";
  name: string;
  description: string;
  argumentHint?: string;
  source: string;
  /** What to put in the input box when selected (`/name `). */
  insertText: string;
  score?: number;
}

export interface CommandSuggestOptions {
  cwd: string;
  query: string;
  limit?: number;
  surface?: "cli" | "desktop";
  userDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Skills the user may invoke (enabled, user-invocable). */
  skills?: { name: string; description: string }[];
  /** Enabled agents. */
  agents?: { name: string; description: string }[];
  /** Pre-scanned custom commands (otherwise scanned, cached ~2 s). */
  commands?: CustomCommand[];
}

const scanCache = new Map<string, { at: number; scan: CommandScan }>();
export function cachedScanCommands(o: CommandScanOptions, ttlMs = 2000): CommandScan {
  const key = `${o.cwd}|${o.userDir ?? ""}|${(o.env ?? process.env).COATCARD_CLAUDE_SKILLS ?? ""}`;
  const hit = scanCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.scan;
  const scan = scanCommands(o);
  scanCache.set(key, { at: Date.now(), scan });
  if (scanCache.size > 20) scanCache.delete(scanCache.keys().next().value!);
  return scan;
}

function fuzzy(q: string, name: string, desc: string): number {
  if (!q) return 1;
  const n = name.toLowerCase();
  if (n === q) return 100;
  if (n.startsWith(q)) return 80 - Math.min(20, n.length - q.length);
  const seg = n.split(/[:_.-]/).some((s) => s.startsWith(q));
  if (seg) return 60;
  if (n.includes(q)) return 50;
  let i = 0;
  for (const c of n) if (c === q[i]) i++;
  if (i === q.length) return 30;
  if (desc.toLowerCase().includes(q)) return 10;
  return 0;
}

/** Commands for the `/` menu: built-ins, enabled skills, custom commands, enabled agents; fuzzy-ranked, built-ins win name clashes. */
export function suggestCommands(o: CommandSuggestOptions): { items: CommandItem[] } {
  const q = o.query.replace(/^\//, "").trim().toLowerCase();
  const items: CommandItem[] = [];
  const taken = new Set<string>();
  const add = (it: CommandItem) => { if (taken.has(it.name) && it.kind !== "agent") return; if (it.kind !== "agent") taken.add(it.name); const s = fuzzy(q, it.name, it.description); if (s > 0) items.push({ ...it, score: s + (it.kind === "builtin" ? 3 : 0) }); };
  for (const b of BUILTIN_COMMANDS) {
    if (o.surface && b.surface !== "both" && b.surface !== o.surface) continue;
    add({ kind: "builtin", name: b.name, description: b.description, ...(b.argumentHint ? { argumentHint: b.argumentHint } : {}), source: "builtin", insertText: `/${b.name} ` });
  }
  for (const s of o.skills ?? []) add({ kind: "skill", name: s.name, description: s.description, source: "skill", insertText: `/${s.name} ` });
  const cmds = o.commands ?? cachedScanCommands({ cwd: o.cwd, userDir: o.userDir, home: o.home, env: o.env }).commands;
  for (const c of cmds) add({ kind: "command", name: c.name, description: c.description, ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}), source: c.source, insertText: `/${c.name} ` });
  for (const a of o.agents ?? []) add({ kind: "agent", name: a.name, description: a.description, argumentHint: "<task>", source: "agent", insertText: `/agent ${a.name} ` });
  items.sort((a, b) => b.score! - a.score! || a.name.localeCompare(b.name));
  return { items: items.slice(0, o.limit ?? 30) };
}

export type SlashResolution =
  | { type: "none" }
  | { type: "builtin"; name: string; args: string }
  | { type: "prompt"; label: string; prompt: string; warnings: string[]; mentions: MentionMeta[]; images?: DecodedImage[]; shellCommands: string[] }
  | { type: "error"; message: string };

export interface ResolveSlashOptions extends MentionContext {
  userDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Resolve `/skill-name args` into a prompt (the host owns the SkillManager). Return undefined when not a skill. */
  skill?: (name: string, args: string) => { prompt?: string; error?: string } | undefined;
  /** Built-ins the host handles itself (others fall through as `none`, i.e. plain text). */
  hostBuiltins?: ReadonlySet<string>;
}

/**
 * Decide what a typed `/...` line means. Order: host built-in > skill > custom command; anything else is `none` (plain text).
 * Built-in names are reserved: a custom command cannot shadow them.
 */
export async function resolveSlash(line: string, o: ResolveSlashOptions): Promise<SlashResolution> {
  const p = parseSlash(line);
  if (!p) return { type: "none" };
  const builtin = BUILTIN_COMMANDS.find((b) => b.name === p.name || b.aliases?.includes(p.name));
  if (builtin) return o.hostBuiltins?.has(builtin.name) || o.hostBuiltins?.has(p.name) ? { type: "builtin", name: p.name, args: p.args } : { type: "none" };
  const sk = o.skill?.(p.name, p.args);
  if (sk) return sk.error ? { type: "error", message: sk.error } : { type: "prompt", label: `/${p.name}`, prompt: sk.prompt!, warnings: [], mentions: [], shellCommands: [] }; // skill text is untrusted: never expand @ inside it
  const cmd = cachedScanCommands({ cwd: o.cwd, userDir: o.userDir, home: o.home, env: o.env }).commands.find((c) => c.name === p.name);
  if (!cmd) return { type: "none" };
  const r = await expandCommand(cmd, p.args, o);
  return { type: "prompt", label: `/${cmd.name}`, prompt: r.prompt, warnings: r.warnings, mentions: r.mentions, images: r.images, shellCommands: r.shellCommands };
}
