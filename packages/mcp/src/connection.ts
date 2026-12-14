import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { redactSecrets } from "@coatcard/core";
import { baseEnv, type ResolvedSpec } from "./config.js";
import { resolveCommand } from "./command.js";

/** A tool as the server describes it (untrusted). */
export interface RawTool { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }

export interface McpConnection {
  /** Connect + initialize + first tools/list, all within `timeoutMs`. Rejects (after cleaning up) on failure. */
  start(timeoutMs: number): Promise<{ tools: RawTool[]; listChanged: boolean; serverName?: string }>;
  listTools(timeoutMs: number): Promise<RawTool[]>;
  callTool(name: string, args: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal }): Promise<unknown>;
  /** Close the transport and kill the process tree. Never rejects. */
  close(): Promise<void>;
  /** Redacted stderr tail (stdio) for the UI log; never sent to the model. */
  logTail(): string;
  /** Set by the manager. `reason` is a short redacted string. */
  onClose?: (reason: string) => void;
  onToolsChanged?: () => void;
  pid?: number;
}
export type ConnectionFactory = (spec: ResolvedSpec) => McpConnection;

/** Reject after `ms`, or when `signal` aborts, whichever comes first (independent of the SDK's own timers). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const fin = (f: () => void) => { if (done) return; done = true; clearTimeout(t); signal?.removeEventListener("abort", onAbort); f(); };
    const t = setTimeout(() => fin(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`))), ms);
    t.unref?.();
    const onAbort = () => fin(() => reject(new Error(`${what} was cancelled`)));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then((v) => fin(() => resolve(v)), (e) => fin(() => reject(e)));
  });
}

/** Collect descendant PIDs (deepest first) plus `pid` itself on POSIX using `ps`. */
export function listTreePids(pid: number | undefined): number[] {
  if (!pid || pid <= 0 || process.platform === "win32") return pid && pid > 0 ? [pid] : [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
  if (res.status !== 0 || !res.stdout) return [pid];
  const children = new Map<number, number[]>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const p = Number(m[1]);
    const pp = Number(m[2]);
    let arr = children.get(pp);
    if (!arr) { arr = []; children.set(pp, arr); }
    arr.push(p);
  }
  const seen = new Set<number>([pid]);
  const bfs = [pid];
  for (let i = 0; i < bfs.length; i++) {
    for (const c of children.get(bfs[i]) ?? []) {
      if (!seen.has(c)) { seen.add(c); bfs.push(c); }
    }
  }
  return bfs.reverse();
}

/** Kill a process and its children. Windows: taskkill /T /F (npx leaves grandchildren). Elsewhere: SIGTERM, SIGKILL after 3 s. */
export function killTree(pid: number | undefined, extraPids: number[] = []): Promise<void> {
  if (process.platform === "win32") {
    if (!pid || pid <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const p = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
        p.on("error", () => resolve());
        p.on("close", () => resolve());
      } catch { resolve(); }
    });
  }
  const targets = [...new Set([...listTreePids(pid), ...extraPids])].filter((p) => p > 0);
  if (!targets.length) return Promise.resolve();
  let signaled = false;
  for (const p of targets) {
    try { process.kill(p, "SIGTERM"); signaled = true; } catch { /* already gone */ }
  }
  if (!signaled) return Promise.resolve();
  const t = setTimeout(() => {
    for (const p of targets) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
  }, 3000);
  t.unref?.();
  return Promise.resolve();
}

const LOG_MAX = 64 * 1024;
const MAX_NOTIFICATIONS_PER_SEC = 100;

/** The real connection: official TypeScript SDK over stdio or streamable HTTP. */
export class SdkConnection implements McpConnection {
  onClose?: (reason: string) => void;
  onToolsChanged?: () => void;
  pid?: number;
  private client?: Client;
  private transport?: StdioClientTransport | StreamableHTTPClientTransport;
  private log = "";
  private closed = false;
  private notes: number[] = [];
  constructor(private spec: ResolvedSpec, private opts: { version?: string } = {}) {}

  logTail() { return redactSecrets(this.log); }
  private addLog(chunk: string) { this.log = (this.log + chunk).slice(-LOG_MAX); }

  async start(timeoutMs: number) {
    const client = (this.client = new Client({ name: "coatcard", version: this.opts.version ?? "0.0.0" }, { capabilities: {} }));
    client.onerror = (e) => this.addLog(`[client] ${e?.message ?? e}\n`);
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      const now = Date.now();
      this.notes = this.notes.filter((t) => now - t < 1000);
      this.notes.push(now);
      if (this.notes.length > MAX_NOTIFICATIONS_PER_SEC) { void this.dropFlood(); return; }
      this.onToolsChanged?.();
    });
    const s = this.spec;
    if (s.transport === "http") {
      this.transport = new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } });
    } else {
      const { command, args } = resolveCommand(s.command!, s.args ?? []);
      const t = new StdioClientTransport({ command, args, env: { ...baseEnv(), ...(s.env ?? {}) }, cwd: s.cwd, stderr: "pipe" });
      t.stderr?.on("data", (d: Buffer) => this.addLog(d.toString("utf8")));
      this.transport = t;
    }
    const transport = this.transport;
    transport.onclose = () => {
      if (this.closed) return;
      this.closed = true;
      this.onClose?.("the server process exited or the connection closed");
    };
    const first = async () => {
      await client.connect(transport);
      this.pid = transport instanceof StdioClientTransport ? transport.pid ?? undefined : undefined;
      const tools = await this.listAll(timeoutMs);
      const caps = client.getServerCapabilities();
      return { tools, listChanged: !!caps?.tools?.listChanged, serverName: client.getServerVersion()?.name };
    };
    try {
      return await withTimeout(first(), timeoutMs, "starting the server");
    } catch (e) {
      this.pid ||= transport instanceof StdioClientTransport ? transport.pid ?? undefined : undefined;
      await this.close();
      throw e;
    }
  }

  private async dropFlood() {
    this.addLog("[coatcard] dropped: server sent more than 100 notifications per second\n");
    if (this.closed) return;
    await this.close();
    this.onClose?.("the server was disconnected for flooding notifications");
  }

  private async listAll(timeoutMs: number): Promise<RawTool[]> {
    const out: RawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await this.client!.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs });
      for (const t of r.tools) out.push({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations ? { readOnlyHint: t.annotations.readOnlyHint } : undefined });
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  listTools(timeoutMs: number) { return withTimeout(this.listAll(timeoutMs), timeoutMs, "listing tools"); }

  callTool(name: string, args: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal }) {
    if (!this.client || this.closed) return Promise.reject(new Error("not connected"));
    const ac = new AbortController();
    const abort = () => ac.abort();
    o.signal?.addEventListener("abort", abort, { once: true });
    const call = this.client.callTool({ name, arguments: args }, undefined, { timeout: o.timeoutMs, signal: ac.signal });
    call.catch(() => {}); // the race below reports it; avoid an unhandled rejection after a timeout
    return withTimeout(call, o.timeoutMs, "the tool call", o.signal).finally(() => { o.signal?.removeEventListener("abort", abort); ac.abort(); });
  }

  async close() {
    const pid = this.pid ?? (this.transport instanceof StdioClientTransport ? this.transport.pid ?? undefined : undefined);
    this.closed = true;
    const win = process.platform === "win32";
    // Snapshot descendants before client.close() closes stdin and causes the server to exit, reparenting children to PID 1.
    const tree = !win && pid ? listTreePids(pid) : [];
    if (win) await killTree(pid);
    try { await withTimeout(this.client?.close() ?? Promise.resolve(), 4000, "closing"); } catch { /* ignore */ }
    if (!win) await killTree(pid, tree);
    this.client = undefined;
  }
}
