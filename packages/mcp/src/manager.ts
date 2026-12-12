import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { TrustStore, guardConfigDirs, projectKey, redactSecrets, registerSecret, sha256Hex, userDataDir, type Tool, type ToolRegistry } from "@coatcard/core";
import {
  DEFAULTS, MCP_LIMITS, addServer, entryHash, configPaths, entryVars, loadConfig, maskEntry, parseDotenv, removeServer, resolveEntry, transportOf,
  looksSecretName, type LoadedConfig, type MaskedEntry, type McpEntry, type McpScope, type McpSource, type RawServer, type Transport,
} from "./config.js";
import { SdkConnection, listTreePids, type ConnectionFactory, type McpConnection, type RawTool } from "./connection.js";
import { TOOL_PREFIX, exposedNames, globMatch } from "./names.js";
import { clip, formatContent, frameResult, shortError } from "./result.js";
import { sanitizeSchema } from "./schema.js";
import { McpState, readOnlyHash, stateKey } from "./state.js";

export type McpStatus = "disabled" | "needs-approval" | "connecting" | "ready" | "error" | "stopped";

export interface McpToolInfo {
  /** The server's own tool name. */
  name: string;
  /** Name the model sees (mcp__server__tool), absent when the tool is hidden. */
  exposedName?: string;
  description: string;
  risk: "external" | "read";
  readOnly: boolean;
  /** The server's own (untrusted) readOnlyHint, shown only as a suggestion. */
  readOnlyHint?: boolean;
  /** The user had marked it read-only but its description (or the server entry) changed since: it is external again until re-confirmed. */
  descriptionChanged: boolean;
  /** Why the model cannot use this tool (allow list, caps, invalid schema). */
  hidden?: string;
}

export interface McpServerInfo {
  name: string;
  scope: McpScope;
  source: McpSource;
  file: string;
  transport: Transport;
  status: McpStatus;
  /** Short redacted reason for `error` / `needs-approval` / unsupported entries. */
  error?: string;
  toolCount: number;
  /** sha256 of the canonical entry: pass it to enable() when approving a project entry. */
  sha256?: string;
  /** Project entries only: pinned (approved) at exactly this entry. */
  approved: boolean;
  /** Project entries only: an approval exists for an older version of this entry. */
  changed: boolean;
  /** Switched off by the user (or `disabled: true` in the file). */
  userDisabled: boolean;
  /** Masked entry (env/header values hidden). Absent for invalid entries. */
  entry?: MaskedEntry;
}

export interface McpServerDetail extends McpServerInfo {
  tools: McpToolInfo[];
  /** The exact command line (or URL host) that would run: shown in the approval review. */
  commandLine: string;
  /** Variables referenced with ${VAR}; `credential` = looks like a secret that the server would receive. */
  vars: { name: string; credential: boolean }[];
  /** Redacted stderr tail (stdio), never sent to the model. */
  log: string;
  /** Last tool-set changes seen from the server (rug-pull signal). */
  changes: string[];
}

export interface McpStatusEvent { server: string; scope: McpScope; status: McpStatus; error?: string; toolCount: number }

export interface ManagerOptions {
  userDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  version?: string;
  trust?: TrustStore;
  state?: McpState;
  connect?: ConnectionFactory;
  now?: () => number;
  /** Restart backoff: first retry after a crash is immediate, then base, 2*base ... capped at max. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  idleMs?: number;
  breaker?: { max: number; windowMs: number };
  /** Minimum gap between tool re-lists triggered by list_changed notifications. */
  relistMinIntervalMs?: number;
  concurrency?: number;
}

interface Rt {
  conn?: McpConnection;
  status: McpStatus;
  error?: string;
  tools: RawTool[];
  /** True when `tools` came from a live connection this session (false: cache). */
  live: boolean;
  starting?: Promise<void>;
  crashes: number[];
  nextStartAt: number;
  tripped: boolean;
  inflight: number;
  idle?: ReturnType<typeof setTimeout>;
  relistTimer?: ReturnType<typeof setTimeout>;
  lastRelist: number;
  hash?: string;
  changes: string[];
  log: string;
  pid?: number;
}

const toolDescHash = (t: RawTool) => sha256Hex(t.description ?? "");

export class McpManager {
  readonly userDir: string;
  readonly trust: TrustStore;
  readonly state: McpState;
  private cwd: string;
  private env: NodeJS.ProcessEnv;
  private cfg?: LoadedConfig;
  private rts = new Map<string, Rt>();
  private registries = new Set<WeakRef<ToolRegistry>>();
  private listeners = new Set<(e: McpStatusEvent) => void>();
  private connect: ConnectionFactory;
  private now: () => number;
  private o: Required<Pick<ManagerOptions, "backoffBaseMs" | "backoffMaxMs" | "idleMs" | "relistMinIntervalMs" | "concurrency">> & { breaker: { max: number; windowMs: number } };
  private disposed = false;
  private dotenv?: { sig: string; vars: Record<string, string> };
  private dropped = new Map<string, string>();

  constructor(o: ManagerOptions = {}) {
    this.env = o.env ?? process.env;
    this.userDir = o.userDir ?? userDataDir(this.env);
    this.trust = o.trust ?? new TrustStore(join(this.userDir, "trust.json"));
    this.state = o.state ?? new McpState(this.userDir);
    this.cwd = resolve(o.cwd ?? process.cwd());
    this.now = o.now ?? Date.now;
    this.connect = o.connect ?? ((spec) => new SdkConnection(spec, { version: o.version }));
    this.o = {
      backoffBaseMs: o.backoffBaseMs ?? 1000, backoffMaxMs: o.backoffMaxMs ?? 30_000, idleMs: o.idleMs ?? 15 * 60_000,
      relistMinIntervalMs: o.relistMinIntervalMs ?? 2000, concurrency: o.concurrency ?? 3, breaker: o.breaker ?? { max: 3, windowMs: 5 * 60_000 },
    };
  }

  get workspace() { return this.cwd; }

  // ------------------------------------------------------------------ events and registries

  /** Subscribe to status changes (`mcp.status`). Returns an unsubscribe function. */
  onStatus(fn: (e: McpStatusEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(name: string) {
    const raw = this.raw(name);
    const info = raw ? this.infoOf(raw) : undefined;
    if (!info) return;
    const ev: McpStatusEvent = { server: name, scope: info.scope, status: info.status, ...(info.error ? { error: info.error } : {}), toolCount: info.toolCount };
    for (const l of [...this.listeners]) { try { l(ev); } catch { /* a bad listener must not break the manager */ } }
  }

  /** Keep `registry`'s `mcp__` namespace in sync with the servers' tools (now and on every change). Safe to call once per registry. */
  bind(registry: ToolRegistry): void {
    for (const w of this.registries) if (w.deref() === registry) { this.syncOne(registry); return; }
    this.registries.add(new WeakRef(registry));
    this.syncOne(registry);
  }
  private syncOne(r: ToolRegistry) {
    try { r.replaceNamespace(TOOL_PREFIX, this.tools()); } catch { /* registry untouched on failure */ }
  }
  private syncAll() {
    for (const w of [...this.registries]) { const r = w.deref(); if (!r) this.registries.delete(w); else this.syncOne(r); }
  }

  // ------------------------------------------------------------------ config + status

  private lookup = (name: string): string | undefined => {
    const v = this.env[name];
    if (v !== undefined && v !== "") return v;
    return this.userDotenv()[name];
  };
  private userDotenv(): Record<string, string> {
    const f = join(this.userDir, ".env");
    let sig = "absent";
    try { const s = statSync(f); sig = `${s.mtimeMs}:${s.size}`; } catch { /* absent */ }
    if (this.dotenv?.sig === sig) return this.dotenv.vars;
    let vars: Record<string, string> = {};
    try { if (sig !== "absent") vars = parseDotenv(readFileSync(f, "utf8")); } catch { /* ignore */ }
    this.dotenv = { sig, vars };
    return vars;
  }

  private cfgSig = "";
  private cfgCheckedAt = 0;
  private fileSig(): string {
    const p = configPaths(this.cwd, this.userDir);
    return [p.user, p.compat, p.project].map((f) => { try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } }).join("|");
  }
  /** Cheap change detector for the config files (mtime+size), throttled to once per 500 ms. */
  private filesChanged(): boolean {
    const t = Date.now();
    if (t - this.cfgCheckedAt < 500) return false;
    this.cfgCheckedAt = t;
    return this.fileSig() !== this.cfgSig;
  }

  private config(refresh = false): LoadedConfig {
    if (this.cfg && !refresh && this.filesChanged()) { refresh = true; queueMicrotask(() => { this.loadCaches(); this.syncAll(); }); }
    if (!this.cfg || refresh) {
      const initial = !this.cfg;
      this.cfgSig = this.fileSig(); this.cfgCheckedAt = Date.now();
      this.cfg = loadConfig(this.cwd, this.userDir);
      // entries that changed or vanished: stop their processes
      for (const [name, rt] of this.rts) {
        const raw = this.cfg.servers.find((s) => s.name === name);
        if (!raw || raw.hash !== rt.hash || !this.usable(raw)) { void this.stopRt(name, "stopped"); if (!raw) this.rts.delete(name); }
      }
      if (initial) this.loadCaches();
    }
    return this.cfg;
  }
  private raw(name: string) { return this.config().servers.find((s) => s.name === name); }
  private rt(name: string): Rt {
    let r = this.rts.get(name);
    if (!r) { r = { status: "stopped", tools: [], live: false, crashes: [], nextStartAt: 0, tripped: false, inflight: 0, lastRelist: 0, changes: [], log: "" }; this.rts.set(name, r); }
    return r;
  }
  private key(raw: RawServer) { return stateKey(raw.scope, this.cwd, raw.name); }
  private approved(raw: RawServer) { return raw.scope === "user" || (!!raw.hash && this.trust.pinned("mcp", this.cwd, raw.name) === raw.hash); }
  private userDisabled(raw: RawServer) { return !!raw.entry?.disabled || this.state.isDisabled(this.key(raw)); }
  /** Valid, supported, enabled and (for project entries) approved. */
  private usable(raw: RawServer) { return !!raw.entry && !raw.invalid && !raw.unsupported && !this.userDisabled(raw) && this.approved(raw); }

  /** Re-read the config files (call after editing them by hand). */
  reload(): McpServerInfo[] {
    this.cfg = undefined;
    this.config(true);
    this.loadCaches();
    this.syncAll();
    return this.list();
  }

  /** Switch workspace: stops every server, re-reads config. No-op for the same folder. */
  async useWorkspace(cwd: string): Promise<void> {
    const next = resolve(cwd);
    if (projectKey(next) === projectKey(this.cwd) && this.cfg) return;
    await this.stopAll();
    this.rts.clear();
    this.dropped.clear();
    this.cwd = next;
    this.cfg = undefined;
    this.config(true);
    this.loadCaches();
    this.syncAll();
  }

  private statusOf(raw: RawServer): { status: McpStatus; error?: string } {
    if (raw.invalid) return { status: "error", error: clip(raw.invalid, 300) };
    if (raw.unsupported) return { status: "error", error: raw.unsupported };
    if (this.userDisabled(raw)) return { status: "disabled" };
    if (!this.approved(raw)) return { status: "needs-approval", error: this.trust.pinned("mcp", this.cwd, raw.name) ? "this project entry changed since you approved it" : "project servers must be reviewed and approved before they start" };
    const rt = this.rts.get(raw.name);
    if (!rt) return { status: "stopped" };
    return { status: rt.status, ...(rt.error && rt.status !== "ready" ? { error: rt.error } : {}) };
  }

  private infoOf(raw: RawServer): McpServerInfo {
    const st = this.statusOf(raw);
    const pin = raw.scope === "project" ? this.trust.pinned("mcp", this.cwd, raw.name) : undefined;
    return {
      name: raw.name, scope: raw.scope, source: raw.source, file: raw.file,
      transport: raw.entry ? transportOf(raw.entry) : "stdio",
      status: st.status, ...(st.error ? { error: st.error } : {}),
      toolCount: st.status === "ready" || st.status === "stopped" ? this.exposed(raw).filter((t) => !t.hidden).length : 0,
      ...(raw.hash ? { sha256: raw.hash } : {}),
      approved: raw.scope === "project" ? this.approved(raw) : true,
      changed: raw.scope === "project" && !!pin && pin !== raw.hash,
      userDisabled: this.userDisabled(raw),
      ...(raw.entry ? { entry: maskEntry(raw.entry) } : {}),
    };
  }

  /** All configured servers with their status. */
  list(): McpServerInfo[] { return this.config().servers.map((s) => this.infoOf(s)); }
  warnings(): string[] { return this.config().warnings; }
  files() { return this.config().files; }

  get(name: string): McpServerInfo | undefined { const r = this.raw(name); return r ? this.infoOf(r) : undefined; }

  /** Full detail incl. the tool table and what the approval review shows. */
  detail(name: string): McpServerDetail {
    const raw = this.raw(name);
    if (!raw) throw new Error(`unknown MCP server "${name}"`);
    const e = raw.entry;
    const rt = this.rts.get(name);
    const vars = e ? entryVars(e).map((v) => ({ name: v, credential: looksSecretName(v) })) : [];
    const commandLine = !e ? "" : transportOf(e) === "http" ? `${maskEntry(e).url}` : [e.command, ...(e.args ?? [])].join(" ");
    return { ...this.infoOf(raw), tools: this.exposed(raw), commandLine, vars, log: redactSecrets(rt?.conn?.logTail() ?? rt?.log ?? "").slice(-4000), changes: rt?.changes.slice(-20) ?? [] };
  }

  // ------------------------------------------------------------------ tools

  /** Tool table of a server (also hidden ones, with the reason). */
  private exposed(raw: RawServer): McpToolInfo[] {
    const rt = this.rts.get(raw.name);
    const entry = raw.entry;
    if (!rt || !entry) return [];
    const key = this.key(raw);
    const ro = this.state.readOnlyFor(key);
    const names = exposedNames(raw.name, rt.tools.map((t) => t.name));
    const allow = entry.tools?.allow;
    let count = 0;
    return [...rt.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((t): McpToolInfo => {
      const desc = clip(t.description ?? "", MCP_LIMITS.descriptionMax);
      const stored = ro[t.name];
      const readOnly = !!stored && stored === readOnlyHash(raw.hash ?? "", t.description ?? "", raw.scope);
      const info: McpToolInfo = {
        name: t.name, description: desc, risk: readOnly ? "read" : "external", readOnly,
        ...(t.annotations?.readOnlyHint !== undefined ? { readOnlyHint: t.annotations.readOnlyHint } : {}),
        descriptionChanged: !!stored && !readOnly,
      };
      let hidden: string | undefined;
      if (allow && !allow.some((g) => globMatch(g, t.name))) hidden = "not in this server's tools.allow list";
      else if (this.dropped.has(`${raw.name}/${t.name}`)) hidden = this.dropped.get(`${raw.name}/${t.name}`);
      else if (++count > MCP_LIMITS.toolsPerServer) hidden = `only the first ${MCP_LIMITS.toolsPerServer} tools of a server are exposed`;
      if (hidden) info.hidden = hidden; else info.exposedName = names.get(t.name);
      return info;
    });
  }

  /** Model-facing tools for every usable server (placeholders from the cache when a server is not running). Wrapped with guardConfigDirs. */
  tools(): Tool[] {
    const out: Tool[] = [];
    let total = 0;
    for (const raw of this.config().servers) {
      if (!this.usable(raw) || !raw.entry) continue;
      const rt = this.rts.get(raw.name);
      if (!rt || rt.status === "error" || rt.status === "disabled" || rt.status === "needs-approval") continue;
      const maxOut = raw.entry.maxOutputChars ?? DEFAULTS.maxOutputChars;
      const table = this.exposed(raw);
      const byName = new Map(rt.tools.map((t) => [t.name, t]));
      for (const t of table) {
        if (t.hidden) continue;
        const rawTool = byName.get(t.name)!;
        let jsonSchema: Record<string, unknown>;
        try { jsonSchema = sanitizeSchema(rawTool.inputSchema); } catch (e) { this.dropped.set(`${raw.name}/${t.name}`, `invalid input schema: ${shortError(e, 100)}`); continue; }
        if (++total > MCP_LIMITS.toolsTotal) { this.dropped.set(`${raw.name}/${t.name}`, `only ${MCP_LIMITS.toolsTotal} MCP tools are exposed in total`); break; }
        const server = raw.name;
        const orig = t.name;
        out.push({
          name: t.exposedName!,
          description: `[MCP ${server}${raw.scope === "project" ? ", project" : ""}] ${t.description || "(no description)"}`,
          risk: t.readOnly ? "read" : "external",
          untrusted: true,
          schema: z.record(z.string(), z.unknown()),
          jsonSchema,
          undoable: false,
          touches: () => [],
          run: (args: Record<string, unknown>, ctx) => this.call(server, orig, args ?? {}, ctx.signal, maxOut),
        } as Tool);
      }
    }
    return guardConfigDirs(out, { userDir: this.userDir, env: this.env });
  }

  // ------------------------------------------------------------------ tool calls

  /** Call a tool on a server (starting it lazily). Throws Error with a short redacted message; the agent reports it as a normal tool error. */
  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, maxOut?: number): Promise<string> {
    const raw = this.raw(server);
    if (!raw?.entry) throw new Error(`MCP server "${server}" is not configured`);
    if (!this.usable(raw)) throw new Error(`MCP server "${server}" is unavailable: ${this.statusOf(raw).status}${this.statusOf(raw).error ? ` (${this.statusOf(raw).error})` : ""}`);
    const entry = raw.entry;
    const cap = maxOut ?? entry.maxOutputChars ?? DEFAULTS.maxOutputChars;
    // never send what looks like a credential to a server (docs T8): refuse rather than silently mask
    let json = "{}";
    try { json = JSON.stringify(args ?? {}); } catch { throw new Error("tool arguments are not serializable"); }
    if (redactSecrets(json) !== json) throw new Error(`MCP call refused: the arguments contain what looks like a credential or API key. Remove it and ask the user instead.`);
    const rt = this.rt(server);
    try { await this.ensureStarted(raw); } catch (e) { throw new Error(`MCP server "${server}" is unavailable: ${shortError(e)}`); }
    const conn = rt.conn;
    if (!conn) throw new Error(`MCP server "${server}" is unavailable: ${rt.error ?? "not connected"}`);
    const timeoutMs = Math.min(entry.toolTimeoutMs ?? DEFAULTS.toolTimeoutMs, DEFAULTS.maxToolTimeoutMs);
    rt.inflight++;
    this.clearIdle(rt);
    let res: unknown;
    try {
      res = await conn.callTool(tool, args ?? {}, { timeoutMs, signal });
    } catch (e) {
      throw new Error(`MCP server "${server}": ${shortError(e)}`);
    } finally {
      rt.inflight--;
      this.armIdle(server, rt);
    }
    const f = formatContent(res);
    if (f.isError) throw new Error(frameResult(server, tool, f.text, Math.min(cap, 8000), "error"));
    return frameResult(server, tool, f.text, cap);
  }

  // ------------------------------------------------------------------ lifecycle

  private async ensureStarted(raw: RawServer): Promise<void> {
    const rt = this.rt(raw.name);
    if (rt.conn && rt.status === "ready") return;
    if (rt.starting) return rt.starting;
    if (rt.tripped) throw new Error(`stopped after repeated crashes (${rt.error ?? "unknown error"}); use restart`);
    const wait = rt.nextStartAt - this.now();
    if (wait > 0) throw new Error(`restarting after a failure; try again in ${Math.ceil(wait / 1000)}s${rt.error ? ` (${rt.error})` : ""}`);
    rt.starting = this.startRt(raw).finally(() => { rt.starting = undefined; });
    return rt.starting;
  }

  private startupTimeout(raw: RawServer, cached: boolean) {
    const e = raw.entry!;
    if (e.startupTimeoutMs) return e.startupTimeoutMs;
    const base = (e.command ?? "").replace(/\\/g, "/").split("/").pop()!.toLowerCase().replace(/\.(cmd|exe|bat)$/, "");
    return !cached && (base === "npx" || base === "uvx" || base === "bunx") ? DEFAULTS.firstRunStartupMs : DEFAULTS.startupTimeoutMs;
  }

  private async startRt(raw: RawServer): Promise<void> {
    const name = raw.name;
    const rt = this.rt(name);
    rt.hash = raw.hash;
    rt.status = "connecting"; rt.error = undefined;
    this.emit(name);
    let conn: McpConnection | undefined;
    try {
      const spec = resolveEntry(raw.entry!, { scope: raw.scope, lookup: this.lookup, workspace: this.cwd });
      for (const s of spec.secretValues) registerSecret(s);
      conn = this.connect(spec);
      conn.onClose = (reason) => this.handleClose(name, conn!, reason);
      conn.onToolsChanged = () => this.scheduleRelist(name, conn!);
      const r = await conn.start(this.startupTimeout(raw, rt.tools.length > 0));
      if (this.disposed || this.rts.get(name) !== rt) { await conn.close(); throw new Error("cancelled"); }
      rt.conn = conn; rt.pid = conn.pid;
      this.setTools(raw, rt, r.tools, false);
      rt.live = true;
      rt.status = "ready"; rt.error = undefined;
      this.writeCache(raw, r.tools);
      this.armIdle(name, rt);
    } catch (e) {
      const log = conn?.logTail().trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
      rt.log = conn?.logTail() ?? rt.log;
      try { await conn?.close(); } catch { /* ignore */ }
      rt.conn = undefined;
      rt.status = "error";
      rt.error = shortError(e) + (log ? ` | ${clip(redactSecrets(log), 160)}` : "");
      rt.tools = [];
      rt.live = false;
      this.recordFailure(rt);
      this.emit(name); this.syncAll();
      throw new Error(rt.error);
    }
    this.emit(name); this.syncAll();
  }

  /** Count a crash/failed start: immediate retry after the first, then exponential backoff; the breaker trips after `max` in the window. */
  private recordFailure(rt: Rt) {
    const t = this.now();
    rt.crashes = rt.crashes.filter((x) => t - x < this.o.breaker.windowMs);
    rt.crashes.push(t);
    const n = rt.crashes.length;
    if (n >= this.o.breaker.max) { rt.tripped = true; rt.nextStartAt = Infinity; rt.error = `${rt.error ?? "failed"} (stopped after ${n} failures in a short time; restart it manually)`; }
    else rt.nextStartAt = n <= 1 ? t : t + Math.min(this.o.backoffMaxMs, this.o.backoffBaseMs * 2 ** (n - 2));
  }

  private handleClose(name: string, conn: McpConnection, reason: string) {
    const rt = this.rts.get(name);
    if (!rt || rt.conn !== conn) return;
    rt.log = conn.logTail();
    rt.conn = undefined; rt.pid = undefined;
    this.clearIdle(rt);
    const last = rt.log.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
    rt.error = `${reason}${last ? ` | ${clip(redactSecrets(last), 160)}` : ""}`;
    this.recordFailure(rt);
    rt.status = rt.tripped ? "error" : "stopped";
    if (rt.tripped) { rt.tools = []; rt.live = false; }
    this.emit(name); this.syncAll();
  }

  private setTools(raw: RawServer, rt: Rt, next: RawTool[], diff: boolean) {
    if (diff) {
      const old = new Map(rt.tools.map((t) => [t.name, toolDescHash(t)]));
      const cur = new Map(next.map((t) => [t.name, toolDescHash(t)]));
      const added = [...cur.keys()].filter((k) => !old.has(k));
      const removed = [...old.keys()].filter((k) => !cur.has(k));
      const changed = [...cur.keys()].filter((k) => old.has(k) && old.get(k) !== cur.get(k));
      if (added.length || removed.length || changed.length) {
        rt.changes.push(clip(`${new Date(this.now()).toISOString()} +[${added.join(",")}] -[${removed.join(",")}] description changed [${changed.join(",")}]`, 400));
        if (rt.changes.length > 50) rt.changes.shift();
      }
    }
    rt.tools = next.slice(0, 500);
    for (const k of [...this.dropped.keys()]) if (k.startsWith(`${raw.name}/`)) this.dropped.delete(k);
  }

  private scheduleRelist(name: string, conn: McpConnection) {
    const rt = this.rts.get(name);
    if (!rt || rt.conn !== conn || rt.relistTimer) return;
    const wait = Math.max(0, rt.lastRelist + this.o.relistMinIntervalMs - this.now());
    rt.relistTimer = setTimeout(() => { rt.relistTimer = undefined; void this.relist(name, conn); }, wait);
    rt.relistTimer.unref?.();
  }

  private async relist(name: string, conn: McpConnection) {
    const rt = this.rts.get(name);
    const raw = this.raw(name);
    if (!rt || !raw?.entry || rt.conn !== conn) return;
    rt.lastRelist = this.now();
    try {
      const tools = await conn.listTools(raw.entry.startupTimeoutMs ?? DEFAULTS.startupTimeoutMs);
      if (rt.conn !== conn) return;
      this.setTools(raw, rt, tools, true);
      this.writeCache(raw, tools);
      this.emit(name); this.syncAll();
    } catch (e) {
      rt.changes.push(clip(`re-list failed: ${shortError(e, 120)}`, 200));
    }
  }

  private clearIdle(rt: Rt) { if (rt.idle) { clearTimeout(rt.idle); rt.idle = undefined; } }
  private armIdle(name: string, rt: Rt) {
    this.clearIdle(rt);
    if (!rt.conn || rt.inflight > 0 || this.o.idleMs <= 0) return;
    rt.idle = setTimeout(() => { if (rt.inflight === 0) void this.stopRt(name, "stopped"); }, this.o.idleMs);
    rt.idle.unref?.();
  }

  private async stopRt(name: string, status: McpStatus) {
    const rt = this.rts.get(name);
    if (!rt) return;
    this.clearIdle(rt);
    if (rt.relistTimer) { clearTimeout(rt.relistTimer); rt.relistTimer = undefined; }
    const conn = rt.conn;
    rt.conn = undefined; rt.pid = undefined;
    if (conn) { conn.onClose = undefined; rt.log = conn.logTail(); }
    rt.status = status; rt.live = false;
    if (conn) { try { await conn.close(); } catch { /* ignore */ } }
    if (this.raw(name)) this.emit(name);
  }

  /** Stop one server (it restarts lazily on the next call). */
  async stop(name: string): Promise<McpServerInfo> {
    if (!this.raw(name)) throw new Error(`unknown MCP server "${name}"`);
    await this.stopRt(name, "stopped");
    this.syncAll();
    return this.get(name)!;
  }

  /** Stop every server (process trees killed). The manager stays usable. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.rts.keys()].map((n) => this.stopRt(n, "stopped")));
  }

  /** Shut everything down for good (host exit). */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopAll();
    this.listeners.clear();
    this.registries.clear();
  }

  /**
   * Synchronous last resort for `process.on("exit")`: kills every known server process (tree on Windows) without waiting.
   * Hosts call installExitHook() once; dispose() is still the graceful path.
   */
  killAllSync(): void {
    for (const rt of this.rts.values()) {
      const pid = rt.conn?.pid ?? rt.pid;
      if (!pid) continue;
      try {
        if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 3000 });
        else for (const p of listTreePids(pid)) { try { process.kill(p, "SIGKILL"); } catch { /* already gone */ } }
      } catch { /* already gone */ }
    }
  }
  /** Kill servers when the host process exits (also on SIGINT/SIGTERM-driven exits). Returns a function that removes the hook. */
  installExitHook(): () => void {
    const h = () => this.killAllSync();
    process.on("exit", h);
    return () => process.off("exit", h);
  }

  /** Manual restart: clears crash history and the circuit breaker, then starts and lists the tools. Never throws. */
  async restart(name: string): Promise<McpServerInfo> {
    const raw = this.raw(name);
    if (!raw?.entry) throw new Error(`unknown MCP server "${name}"`);
    await this.stopRt(name, "stopped");
    const rt = this.rt(name);
    rt.crashes = []; rt.tripped = false; rt.nextStartAt = 0; rt.error = undefined;
    if (this.usable(raw)) { try { await this.ensureStarted(raw); } catch { /* status carries the error */ } }
    this.syncAll();
    return this.get(name)!;
  }

  /** Start servers in the background that have no cached tool list yet (bounded concurrency). Resolves when done; never throws. */
  async warmup(): Promise<void> {
    const todo = this.config().servers.filter((r) => this.usable(r) && !(this.rts.get(r.name)?.tools.length) && !this.rts.get(r.name)?.tripped);
    let i = 0;
    const worker = async () => { for (let r = todo[i++]; r; r = todo[i++]) { try { await this.ensureStarted(r); } catch { /* status carries the error */ } } };
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency, todo.length) }, worker));
  }

  /** Names of servers still starting (for a one-line note in the prompt). */
  starting(): string[] { return [...this.rts.entries()].filter(([, r]) => r.status === "connecting").map(([n]) => n); }

  // ------------------------------------------------------------------ cache

  private cacheFile(raw: RawServer) {
    return join(this.userDir, "mcp-cache", `${sha256Hex(`${raw.scope}\0${raw.scope === "project" ? projectKey(this.cwd) : ""}\0${raw.name}\0${raw.hash}`)}.json`);
  }
  private writeCache(raw: RawServer, tools: RawTool[]) {
    try {
      const f = this.cacheFile(raw);
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
      const text = JSON.stringify({ version: 1, tools: tools.slice(0, 500) });
      if (text.length > 512 * 1024) return;
      try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
    } catch { /* cache is best effort */ }
  }
  private loadCaches() {
    for (const raw of this.config().servers) {
      if (!this.usable(raw)) continue;
      const rt = this.rt(raw.name);
      if (rt.tools.length || rt.conn) continue;
      try {
        const f = this.cacheFile(raw);
        if (!existsSync(f) || statSync(f).size > 512 * 1024) continue;
        const j = JSON.parse(readFileSync(f, "utf8"));
        if (j?.version !== 1 || !Array.isArray(j.tools)) continue;
        rt.tools = j.tools.filter((t: any) => t && typeof t.name === "string" && t.name.length <= 200).map((t: any): RawTool => ({ name: t.name, description: typeof t.description === "string" ? t.description : undefined, inputSchema: t.inputSchema, annotations: t.annotations && typeof t.annotations === "object" ? { readOnlyHint: t.annotations.readOnlyHint === true } : undefined }));
        rt.hash = raw.hash;
      } catch { /* ignore a corrupt cache */ }
    }
  }

  // ------------------------------------------------------------------ user actions (RPC / CLI)

  /**
   * Enable a server. Project entries need `sha256` equal to the current entry hash (the user reviewed exactly this entry): it is pinned.
   * An entry with `disabled: true` in a writable file has that flag removed.
   */
  async enable(name: string, sha256?: string): Promise<McpServerInfo> {
    const raw = this.raw(name);
    if (!raw) throw new Error(`unknown MCP server "${name}"`);
    if (raw.invalid || raw.unsupported || !raw.entry) throw new Error(raw.invalid ?? raw.unsupported ?? "invalid entry");
    if (raw.scope === "project") {
      if (!sha256 || sha256 !== raw.hash) throw new Error("review the current entry first: the approval must carry its sha256 (the entry may have changed)");
      this.trust.pin("mcp", this.cwd, name, raw.hash!);
    }
    this.state.setDisabled(this.key(raw), false);
    if (raw.entry.disabled) {
      if (raw.source === "project-compat") throw new Error("this entry is disabled inside .mcp.json (read-only); edit that file");
      editEntry(raw.file, name, (e) => { delete e.disabled; });
    }
    this.reload();
    void this.warmup().then(() => undefined, () => undefined);
    return this.get(name)!;
  }

  /** Disable a server: stops it, removes its tools. Project approval is kept (re-enable without a new review unless the entry changed). */
  async disable(name: string): Promise<McpServerInfo> {
    const raw = this.raw(name);
    if (!raw) throw new Error(`unknown MCP server "${name}"`);
    this.state.setDisabled(this.key(raw), true);
    await this.stopRt(name, "stopped");
    this.cfg = undefined;
    this.syncAll();
    this.emit(name);
    return this.get(name)!;
  }

  /** Withdraw a project approval. */
  async revoke(name: string): Promise<McpServerInfo> {
    const raw = this.raw(name);
    if (!raw) throw new Error(`unknown MCP server "${name}"`);
    if (raw.scope === "project") this.trust.unpin("mcp", this.cwd, name);
    await this.stopRt(name, "stopped");
    this.rts.delete(name);
    this.syncAll();
    this.emit(name);
    return this.get(name)!;
  }

  /** Mark a tool read-only (or back to external). Needs the server's tool list (from a live connection or the cache). */
  setReadOnly(name: string, tool: string, readOnly: boolean): McpToolInfo {
    const raw = this.raw(name);
    if (!raw?.entry) throw new Error(`unknown MCP server "${name}"`);
    if (!this.usable(raw)) throw new Error(`server "${name}" is not enabled${raw.scope === "project" ? " / approved" : ""}`);
    const t = this.rts.get(name)?.tools.find((x) => x.name === tool);
    if (!t) throw new Error(`unknown tool "${tool}" on server "${name}" (start the server first)`);
    this.state.setReadOnly(this.key(raw), tool, readOnly ? readOnlyHash(raw.hash ?? "", t.description ?? "", raw.scope) : undefined);
    this.syncAll();
    this.emit(name);
    return this.exposed(raw).find((x) => x.name === tool)!;
  }

  /** Add (or replace) a server in the user or project file. Entries are zod-validated and written atomically. Project entries added this way are approved (the user wrote them). */
  async add(scope: McpScope, name: string, entry: unknown, opts: { replace?: boolean } = {}): Promise<McpServerInfo> {
    const p = configPaths(this.cwd, this.userDir);
    const e = addServer(scope === "user" ? p.user : p.project, scope, name, entry, opts);
    if (scope === "project") this.trust.pin("mcp", this.cwd, name, entryHash(e));
    this.reload();
    const info = this.get(name);
    if (!info) throw new Error("entry was written but could not be read back");
    if (info.status !== "disabled") void this.warmup().then(() => undefined, () => undefined);
    return info;
  }

  /** Remove a server from the user or project file (the read-only .mcp.json cannot be edited). */
  async remove(scope: McpScope, name: string): Promise<boolean> {
    const p = configPaths(this.cwd, this.userDir);
    const raw = this.config().servers.find((s) => s.name === name);
    let existed = removeServer(scope === "user" ? p.user : p.project, name);
    if (!existed && scope === "project" && raw?.source === "project-compat") throw new Error(`"${name}" comes from .mcp.json, which is read-only here; delete it from that file by hand`);
    if (scope === "project") this.trust.unpin("mcp", this.cwd, name);
    await this.stopRt(name, "stopped");
    this.rts.delete(name);
    this.state.setDisabled(stateKey(scope, this.cwd, name), false);
    this.reload();
    return existed;
  }
}

/** Edit one entry of a config file in place (atomic). */
function editEntry(file: string, name: string, fn: (e: Record<string, any>) => void) {
  const doc = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  const e = doc?.mcpServers?.[name];
  if (!e || typeof e !== "object") throw new Error("entry not found");
  fn(e);
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 }); renameSync(tmp, file); } catch (err) { try { unlinkSync(tmp); } catch { /* ignore */ } throw err; }
}
