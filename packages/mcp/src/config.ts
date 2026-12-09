import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { sha256Hex } from "@coatcard/core";

/**
 * MCP configuration files (docs/EXTENSIBILITY.md 2.3).
 *   user scope:    <user data dir>/mcp.json         (the user wrote it: no approval)
 *   project scope: <project>/.coatcard/mcp.json     (repository data: per-entry trust on first use)
 *   compat:        <project>/.mcp.json              (Claude format, read-only, project scope)
 * Entries are validated one by one so a single bad entry never hides the rest of the file.
 */
export const MCP_LIMITS = { fileBytes: 64 * 1024, servers: 20, nameMax: 32, descriptionMax: 600, toolsPerServer: 30, toolsTotal: 100 } as const;
export const DEFAULTS = { startupTimeoutMs: 20_000, toolTimeoutMs: 60_000, maxOutputChars: 40_000, maxToolTimeoutMs: 10 * 60_000, firstRunStartupMs: 60_000 } as const;

export type McpScope = "user" | "project";
export type McpSource = "user" | "project" | "project-compat";

export const serverName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "server name must be 1-32 chars of a-z 0-9 _ - (start with a letter or digit)").refine((s) => !s.includes("__"), "server name must not contain a double underscore");

const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "invalid environment variable name");
const timeout = (max: number) => z.number().int().min(1000).max(max);

/** One server entry as written in a file (strict: unknown keys are rejected with a message). */
export const entrySchema = z.object({
  type: z.enum(["stdio", "http", "streamable-http"]).optional(),
  command: z.string().min(1).max(500).optional(),
  args: z.array(z.string().max(2000)).max(64).optional(),
  env: z.record(envKey, z.string().max(4000)).optional(),
  cwd: z.string().min(1).max(500).optional(),
  url: z.string().max(2000).optional(),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/, "invalid header name"), z.string().max(4000)).optional(),
  startupTimeoutMs: timeout(120_000).optional(),
  toolTimeoutMs: timeout(DEFAULTS.maxToolTimeoutMs).optional(),
  maxOutputChars: z.number().int().min(500).max(200_000).optional(),
  disabled: z.boolean().optional(),
  tools: z.object({ allow: z.array(z.string().min(1).max(100)).max(100).optional() }).strict().optional(),
}).strict().superRefine((e, ctx) => {
  const http = e.type === "http" || e.type === "streamable-http";
  if (http) {
    if (!e.url) ctx.addIssue({ code: "custom", message: "url is required for http servers", path: ["url"] });
    if (e.command || e.args || e.env || e.cwd) ctx.addIssue({ code: "custom", message: "command/args/env/cwd are for stdio servers only" });
  } else {
    if (e.url || e.headers) ctx.addIssue({ code: "custom", message: "url/headers are for http servers only (set type: \"http\")" });
    if (!e.command) ctx.addIssue({ code: "custom", message: "command is required for stdio servers", path: ["command"] });
  }
});
export type McpEntry = z.infer<typeof entrySchema>;
export type Transport = "stdio" | "http";
export const transportOf = (e: McpEntry): Transport => (e.type === "http" || e.type === "streamable-http" ? "http" : "stdio");

export interface ConfigFileInfo { source: McpSource; scope: McpScope; path: string; exists: boolean; writable: boolean }
export interface RawServer {
  name: string;
  scope: McpScope;
  source: McpSource;
  file: string;
  /** Present when the entry parsed; otherwise `invalid` explains why. */
  entry?: McpEntry;
  invalid?: string;
  /** Claude-only shapes (sse/ws/sdk, OAuth-only remote). */
  unsupported?: string;
  /** sha256 of the canonical entry (excluding `disabled`). Absent for invalid entries. */
  hash?: string;
}
export interface LoadedConfig { servers: RawServer[]; warnings: string[]; files: ConfigFileInfo[] }

/** Canonical JSON (sorted keys, defaults dropped) so the hash does not depend on key order or the `disabled` toggle. */
export function canonicalEntry(e: McpEntry): string {
  const { disabled: _d, ...rest } = e;
  const norm: Record<string, unknown> = { ...rest, type: transportOf(e) };
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sort(x)])) : v;
  return JSON.stringify(sort(norm));
}
export const entryHash = (e: McpEntry) => sha256Hex(canonicalEntry(e));

export function configPaths(cwd: string, userDir: string) {
  return {
    user: join(userDir, "mcp.json"),
    project: join(resolve(cwd), ".coatcard", "mcp.json"),
    compat: join(resolve(cwd), ".mcp.json"),
  };
}

function readJsonFile(path: string, warnings: string[]): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const st = statSync(path);
    if (!st.isFile()) return undefined;
    if (st.size > MCP_LIMITS.fileBytes) { warnings.push(`${path}: file is larger than ${MCP_LIMITS.fileBytes / 1024} KB; ignored`); return undefined; }
    const j = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
    if (!j || typeof j !== "object" || Array.isArray(j)) { warnings.push(`${path}: expected a JSON object`); return undefined; }
    return j as Record<string, unknown>;
  } catch (e) {
    warnings.push(`${path}: ${e instanceof SyntaxError ? "invalid JSON" : "unreadable"}`);
    return undefined;
  }
}

/** Claude `.mcp.json` entries use shapes we do not support in v1. */
function unsupportedReason(raw: any): string | undefined {
  const t = raw?.type;
  if (t === "sse") return "SSE transport is not supported in this version (use type \"http\")";
  if (t === "ws" || t === "websocket") return "WebSocket transport is not supported";
  if (t === "sdk") return "SDK servers are not supported";
  if (raw && typeof raw === "object" && (raw.oauth || raw.headersHelper)) return "OAuth / headersHelper servers are not supported (use static headers)";
  return undefined;
}

function parseServers(path: string, source: McpSource, scope: McpScope, doc: Record<string, unknown>, warnings: string[]): RawServer[] {
  const block = doc.mcpServers;
  if (block === undefined) return [];
  if (!block || typeof block !== "object" || Array.isArray(block)) { warnings.push(`${path}: "mcpServers" must be an object`); return []; }
  const out: RawServer[] = [];
  let n = 0;
  for (const [name, raw] of Object.entries(block as Record<string, unknown>)) {
    if (++n > MCP_LIMITS.servers) { warnings.push(`${path}: more than ${MCP_LIMITS.servers} servers; the rest are ignored`); break; }
    const base = { name, scope, source, file: path };
    const nm = serverName.safeParse(name);
    if (!nm.success) { out.push({ ...base, invalid: nm.error.issues[0].message }); continue; }
    const unsupported = unsupportedReason(raw);
    if (unsupported) { out.push({ ...base, unsupported }); continue; }
    const r = entrySchema.safeParse(raw);
    if (!r.success) { out.push({ ...base, invalid: r.error.issues.map((i) => `${i.path.join(".") || "entry"}: ${i.message}`).join("; ").slice(0, 300) }); continue; }
    out.push({ ...base, entry: r.data, hash: entryHash(r.data) });
  }
  return out;
}

/** Read all config files. Project entries override user entries of the same name (whole entry); .coatcard/mcp.json overrides .mcp.json. */
export function loadConfig(cwd: string, userDir: string): LoadedConfig {
  const p = configPaths(cwd, userDir);
  const warnings: string[] = [];
  // order = precedence (later wins): user < project-compat (.mcp.json) < project (.coatcard/mcp.json)
  const files: ConfigFileInfo[] = [
    { source: "user", scope: "user", path: p.user, exists: existsSync(p.user), writable: true },
    { source: "project-compat", scope: "project", path: p.compat, exists: existsSync(p.compat), writable: false },
    { source: "project", scope: "project", path: p.project, exists: existsSync(p.project), writable: true },
  ];
  const byName = new Map<string, RawServer>();
  for (const f of files) {
    if (!f.exists) continue;
    const doc = readJsonFile(f.path, warnings);
    if (!doc) continue;
    for (const s of parseServers(f.path, f.source, f.scope, doc, warnings)) byName.set(s.name, s); // later files win
  }
  return { servers: [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), warnings, files };
}

// ---------------------------------------------------------------- env expansion

/** Variables a project-scope entry may always reference (not secrets). */
export const SAFE_VARS = new Set(["HOME", "USERPROFILE", "USER", "USERNAME", "LANG", "TEMP", "TMP", "TMPDIR", "PATH", "SystemRoot", "APPDATA", "LOCALAPPDATA", "PWD", "workspaceFolder"]);
/** Coatcard's own credentials: a project file may never reference them. */
const OWN_CREDENTIALS = /^(GEMINI|GOOGLE_API|GMAIL|GITHUB|GH_|NOTION|COATCARD|ANTHROPIC|OPENAI)/i;
export const looksSecretName = (n: string) => /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)/i.test(n);

const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Names referenced by `${VAR}` in a string. */
export function referencedVars(s: string): string[] {
  return [...s.matchAll(VAR_RE)].map((m) => m[1]);
}

export interface ExpandContext {
  scope: McpScope;
  /** Variable lookup (process env + user .env). Never the project .env. */
  lookup(name: string): string | undefined;
  workspace: string;
}

/** Variables an entry references, per field (for the review prompt). */
export function entryVars(e: McpEntry): string[] {
  const all = [e.command ?? "", ...(e.args ?? []), ...Object.values(e.env ?? {}), e.url ?? "", ...Object.values(e.headers ?? {})];
  return [...new Set(all.flatMap(referencedVars))].sort();
}

/** Expand `${VAR}` / `${VAR:-default}`; throws a clear error for an unset variable without default or a forbidden reference. */
export function expandString(s: string, ctx: ExpandContext): string {
  return s.replace(VAR_RE, (_m, name: string, def: string | undefined) => {
    if (name === "workspaceFolder") return ctx.workspace;
    if (ctx.scope === "project") {
      if (OWN_CREDENTIALS.test(name)) throw new Error(`a project MCP config may not reference ${name} (Coatcard's own credential); put the server in your user config (~/.coatcard/mcp.json) instead`);
    }
    const v = ctx.lookup(name);
    if (v !== undefined && v !== "") return v;
    if (def !== undefined) return def;
    throw new Error(`environment variable ${name} is not set (set it in your environment or ~/.coatcard/.env, or give a default: \${${name}:-value})`);
  });
}

export interface ResolvedSpec {
  transport: Transport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Resolved values that look like credentials (registered for redaction). */
  secretValues: string[];
}

const urlOk = (u: URL) => u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname));

/** Expand an entry into what we spawn/connect to. Throws Error (redacted by the caller) when a variable is unset, the cwd escapes the project or the URL is not allowed. */
export function resolveEntry(entry: McpEntry, ctx: ExpandContext): ResolvedSpec {
  const secretValues: string[] = [];
  const ex = (s: string, secretish: boolean) => {
    const out = expandString(s, ctx);
    if (secretish && out.length >= 8 && out !== s) secretValues.push(out);
    return out;
  };
  const transport = transportOf(entry);
  if (transport === "http") {
    let u: URL;
    try { u = new URL(ex(entry.url!, true)); } catch (e) { throw new Error(e instanceof Error && /not set|may not/.test(e.message) ? e.message : "invalid url"); }
    if (!urlOk(u)) throw new Error("url must be https (or http://localhost for local development)");
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(entry.headers ?? {})) headers[k] = ex(v, true);
    return { transport, url: u.toString(), headers, secretValues };
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(entry.env ?? {})) env[k] = ex(v, looksSecretName(k) || /\$\{/.test(v));
  let cwd: string | undefined;
  if (entry.cwd) {
    const base = resolve(ctx.workspace);
    cwd = resolve(base, ex(entry.cwd, false).replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? "~"));
    if (ctx.scope === "project") {
      const rel = relative(base, cwd);
      if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("cwd must stay inside the project");
    }
  }
  return { transport, command: ex(entry.command!, false), args: (entry.args ?? []).map((a) => ex(a, false)), env, cwd, secretValues };
}

/** Minimal base environment for a child process (docs 2.4): never the full process.env. */
const BASE_ENV_KEYS = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "ComSpec", "windir", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "PROGRAMFILES", "PROCESSOR_ARCHITECTURE", "USERNAME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM"];
export function baseEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) { const v = src[k]; if (typeof v === "string" && !v.startsWith("()")) out[k] = v; }
  return out;
}

/** Parse a dotenv-style file into a map (never logged). */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// ---------------------------------------------------------------- display (masked)

export interface MaskedEntry {
  type: Transport;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  /** Values are "${VAR}" references (shown as written: they hold no secret) or "****" for literals. */
  env: { name: string; value: string }[];
  headers: { name: string; value: string }[];
  startupTimeoutMs?: number;
  toolTimeoutMs?: number;
  maxOutputChars?: number;
  allow?: string[];
}
const maskValue = (v: string) => (/^\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}$/.test(v) ? v.replace(/:-[^}]*\}$/, ":-****}") : "****");
const maskUrl = (u: string) => { try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname === "/" ? "" : x.pathname}${x.search ? "?****" : ""}`; } catch { return "****"; } };

/** The entry for display: env/header values masked (references kept), URL query and credentials dropped. */
export function maskEntry(e: McpEntry): MaskedEntry {
  const t = transportOf(e);
  return {
    type: t,
    ...(e.command ? { command: e.command } : {}),
    ...(e.args ? { args: e.args.map((a) => (/\$\{/.test(a) ? a : a.length > 200 ? a.slice(0, 200) + "..." : a)) } : {}),
    ...(e.cwd ? { cwd: e.cwd } : {}),
    ...(e.url ? { url: maskUrl(e.url) } : {}),
    env: Object.entries(e.env ?? {}).map(([name, v]) => ({ name, value: maskValue(v) })),
    headers: Object.entries(e.headers ?? {}).map(([name, v]) => ({ name, value: maskValue(v) })),
    ...(e.startupTimeoutMs ? { startupTimeoutMs: e.startupTimeoutMs } : {}),
    ...(e.toolTimeoutMs ? { toolTimeoutMs: e.toolTimeoutMs } : {}),
    ...(e.maxOutputChars ? { maxOutputChars: e.maxOutputChars } : {}),
    ...(e.tools?.allow ? { allow: e.tools.allow } : {}),
  };
}

// ---------------------------------------------------------------- editing (atomic, validated)

const LITERAL_SECRET_VALUE = /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|ntn_|secret_|AIza|AQ\.|sk-|xox[bap]-)/;

/** Throws when a project-scope entry carries a literal secret (project files are committed to git). */
export function assertNoLiteralSecrets(e: McpEntry) {
  const bad = (k: string, v: string) => { if (!/\$\{/.test(v) && (looksSecretName(k) || LITERAL_SECRET_VALUE.test(v) || /^Bearer\s+\S{8,}/i.test(v))) throw new Error(`${k}: do not store a literal secret in a project file (it gets committed). Use "\${NAME}" and set NAME in your environment or ~/.coatcard/.env, or add the server to your user config`); };
  for (const [k, v] of Object.entries(e.env ?? {})) bad(k, v);
  for (const [k, v] of Object.entries(e.headers ?? {})) bad(k, v);
}

function writeAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

function readEditable(path: string): Record<string, any> {
  if (!existsSync(path)) return { version: 1, mcpServers: {} };
  if (statSync(path).size > MCP_LIMITS.fileBytes) throw new Error("config file is too large");
  let j: any;
  try { j = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); } catch { throw new Error("existing config file is not valid JSON; fix it by hand first"); }
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("existing config file is not a JSON object");
  if (j.mcpServers !== undefined && (typeof j.mcpServers !== "object" || !j.mcpServers || Array.isArray(j.mcpServers))) throw new Error("existing config file has an invalid mcpServers block");
  j.mcpServers ??= {};
  return j;
}

/** Validate and write one entry into the project or user file (atomic rename; other entries and keys preserved). Returns the validated entry. */
export function addServer(file: string, scope: McpScope, name: string, entry: unknown, opts: { replace?: boolean } = {}): McpEntry {
  const nm = serverName.parse(name);
  const e = entrySchema.parse(entry);
  if (scope === "project") assertNoLiteralSecrets(e);
  const doc = readEditable(file);
  const exists = Object.hasOwn(doc.mcpServers, nm);
  if (exists && !opts.replace) throw new Error(`server "${nm}" already exists in ${file}`);
  if (!exists && Object.keys(doc.mcpServers).length >= MCP_LIMITS.servers) throw new Error(`at most ${MCP_LIMITS.servers} servers per file`);
  doc.version ??= 1;
  doc.mcpServers[nm] = e;
  const text = JSON.stringify(doc, null, 2) + "\n";
  if (Buffer.byteLength(text) > MCP_LIMITS.fileBytes) throw new Error("config file would exceed 64 KB");
  writeAtomic(file, text);
  return e;
}

/** Remove one entry. Returns whether it existed. */
export function removeServer(file: string, name: string): boolean {
  if (!existsSync(file)) return false;
  const doc = readEditable(file);
  if (!Object.hasOwn(doc.mcpServers, name)) return false;
  delete doc.mcpServers[name];
  writeAtomic(file, JSON.stringify(doc, null, 2) + "\n");
  return true;
}
