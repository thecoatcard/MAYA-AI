import { redactError, redactSecrets, registerSecret, type Permissions, ToolContext, ToolRegistry } from "@coatcard/core";
import { LiveSlotPicker, type LiveSlot } from "./picker.js";
import { geminiTransport, type LiveTransport, type ToolCallReq, type ToolResp, type TransportFactory } from "./transport.js";

export interface LiveEvents {
  onAudio(pcm24k: Uint8Array): void;
  onText(text: string, role: "user" | "model"): void;
  onInterrupted(): void;
  onToolStatus?(name: string, status: "run" | "denied" | "error" | "done"): void;
  onReconnect?(info: { from: string; to: string; reason: string }): void;
  onClose(reason: string): void;
}
/**
 * Trusted host adapter for the opt-in file pilot. The host binds this stable per-connection guard
 * to its approval and executor, which must recheck it immediately before effects.
 */
export interface LivePilotGuard {
  signal: AbortSignal;
  isCurrent(): boolean;
}
export interface LivePilotTools {
  tools: ToolRegistry;
  execute(call: ToolCallReq, guard: LivePilotGuard): Promise<ToolResp>;
}

export interface LiveOptions {
  keys: string[]; models: string[];
  system: string;
  tools: ToolRegistry; permissions: Permissions; ctx: ToolContext;
  events: LiveEvents;
  /** Replaces the entire legacy tool surface while enabled. No legacy fallback. */
  pilotTools?: LivePilotTools;
  /** Test/advanced hooks (optional). */
  transport?: TransportFactory;
  /** Proactive reconnect interval; default 9 min. 0 disables. */
  reconnectAfterMs?: number;
  /** Longest wait for a cooling slot before onClose; default 30s. */
  maxWaitMs?: number;
  /** Longest a connect attempt may take before the next slot is tried; default 20s. */
  connectTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Turn { role: "user" | "model"; text: string }
const MAX_TURNS = 20;
/** Per-turn transcript cap (a long monologue must not grow without bound); the reconnect summary only uses the first 500 chars anyway. */
const MAX_TURN_CHARS = 2000;
const CONNECT_TIMEOUT_MS = 20_000;
const errText = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));

export class LiveSession {
  private picker: LiveSlotPicker;
  private transport?: LiveTransport;
  private slot?: LiveSlot;
  private gen = 0;
  private pilotGeneration?: { controller: AbortController; guard: LivePilotGuard };
  private closed = false;
  private connecting = false;
  private pendingReconnect?: { gen: number; reason: string };
  private handle?: string;
  private turns: Turn[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private factory: TransportFactory;

  private constructor(private o: LiveOptions) {
    o.keys.forEach(registerSecret);
    this.picker = new LiveSlotPicker(o.keys, o.models, o.now);
    this.factory = o.transport ?? geminiTransport;
  }

  static async start(opts: LiveOptions): Promise<LiveSession> {
    if (!opts.keys.length || !opts.models.length) throw new Error("No Gemini keys/models configured");
    const s = new LiveSession(opts);
    const ok = await s.connect("start", false);
    if (!ok) throw new Error("Could not open a Gemini Live session on any key/model");
    return s;
  }

  sendAudio(pcm16k: Uint8Array) {
    try { this.transport?.sendAudio(pcm16k); } catch (e) { this.onFailure(this.gen, e); }
  }
  sendText(text: string) {
    this.record("user", text);
    try { this.transport?.sendText(text); } catch (e) { this.onFailure(this.gen, e); }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.gen++;
    this.invalidatePilot();
    clearTimeout(this.timer);
    this.transport?.close();
    this.o.events.onClose("closed");
  }

  private record(role: "user" | "model", text: string) {
    const last = this.turns[this.turns.length - 1];
    if (last && last.role === role) last.text = (last.text + text).slice(0, MAX_TURN_CHARS);
    else this.turns.push({ role, text: text.slice(0, MAX_TURN_CHARS) });
    if (this.turns.length > MAX_TURNS) this.turns.shift();
  }
  private summary(): string | undefined {
    if (!this.turns.length) return undefined;
    const body = this.turns.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.text.trim().slice(0, 500)}`).join("\n");
    return `[Session reconnected. Recent conversation for context; continue naturally without re-greeting.]\n${body}`;
  }

  /** Connect to the next healthy slot. Returns false if exhausted (does not call onClose). */
  private async connect(reason: string, isReconnect: boolean): Promise<boolean> {
    const from = this.slot?.id ?? "";
    const prevModel = this.slot?.model;
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const maxWait = this.o.maxWaitMs ?? 30_000;
    let waited = 0;
    for (;;) {
      if (this.closed) return false;
      const slot = this.picker.next();
      if (!slot) {
        // Initial Start is user-visible. Try healthy fallbacks, but don't hide a provider
        // failure behind the active-session cooldown; the user can explicitly retry.
        if (!isReconnect) return false;
        const w = this.picker.waitMs();
        if (!Number.isFinite(w) || waited + w > maxWait) return false;
        await sleep(w);
        waited += w;
        continue;
      }
      const gen = ++this.gen;
      const useHandle = this.handle && slot.model === prevModel ? this.handle : undefined;
      try {
        const t = await this.openTransport({
          key: slot.key, model: slot.model, system: this.o.system, tools: (this.o.pilotTools?.tools ?? this.o.tools).specs(), resumeHandle: useHandle,
          handlers: this.handlers(gen),
        });
        if (this.closed || gen !== this.gen) { t.close(); return false; }
        this.transport = t;
        if (this.o.pilotTools && this.pendingReconnect?.gen !== gen) this.openPilot(gen);
        this.slot = slot;
        if (!useHandle) this.handle = undefined;
        if (isReconnect) {
          if (!useHandle) { const s = this.summary(); if (s) t.sendText(s); }
          this.o.events.onReconnect?.({ from, to: slot.id, reason });
        }
        this.armTimer(gen);
        return true;
      } catch (e) {
        this.invalidatePilot();
        redactError(e);
        this.picker.fail(slot, e);
      }
    }
  }

  /** Open a transport with a deadline; a connect that resolves after the deadline is closed, not leaked. */
  private openTransport(args: Parameters<TransportFactory>[0]): Promise<LiveTransport> {
    return new Promise<LiveTransport>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { done = true; reject(Object.assign(new Error("DEADLINE_EXCEEDED: Live connect timed out"), { status: 408 })); }, this.o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
      (timer as any).unref?.();
      this.factory(args).then(
        (t) => { clearTimeout(timer); if (done) t.close(); else { done = true; resolve(t); } },
        (e) => { clearTimeout(timer); if (!done) { done = true; reject(e); } },
      );
    });
  }

  private armTimer(gen: number) {
    clearTimeout(this.timer);
    const ms = this.o.reconnectAfterMs ?? 9 * 60_000;
    if (ms > 0) {
      this.timer = setTimeout(() => this.reconnect(gen, "proactive reconnect (session time limit)"), ms);
      (this.timer as any).unref?.();
    }
  }

  private onFailure(gen: number, e: unknown) {
    if (gen !== this.gen || this.closed) return;
    if (this.slot) this.picker.fail(this.slot, e);
    this.reconnect(gen, errText(e));
  }

  private reconnect(gen: number, reason: string) {
    if (gen !== this.gen || this.closed) return;
    // A failure that arrives while a reconnect is in flight (e.g. the fresh transport dies immediately) must not be lost.
    if (this.connecting) {
      this.pendingReconnect = { gen, reason };
      this.invalidatePilot();
      return;
    }
    clearTimeout(this.timer);
    const old = this.transport;
    this.transport = undefined;
    this.gen++; // invalidate old transport events
    this.connecting = true;
    this.invalidatePilot();
    void (async () => {
      const ok = await this.connect(reason, true);
      old?.close();
      if (!ok && !this.closed) {
        this.closed = true;
        this.gen++;
        this.o.events.onClose(`all keys/models exhausted: ${redactSecrets(reason)}`);
      }
    })().finally(() => {
      this.connecting = false;
      const p = this.pendingReconnect;
      this.pendingReconnect = undefined;
      if (p && !this.closed && p.gen === this.gen) this.reconnect(p.gen, p.reason);
    });
  }

  private openPilot(gen: number) {
    const controller = new AbortController();
    const signal = this.o.ctx.signal
      ? AbortSignal.any([controller.signal, this.o.ctx.signal])
      : controller.signal;
    const guard: LivePilotGuard = {
      signal,
      isCurrent: () => !signal.aborted && !this.closed && gen === this.gen && this.pilotGeneration?.guard === guard,
    };
    this.pilotGeneration = { controller, guard };
  }

  private invalidatePilot() {
    const previous = this.pilotGeneration;
    this.pilotGeneration = undefined;
    previous?.controller.abort();
  }

  private handlers(gen: number) {
    const live = () => gen === this.gen && !this.closed;
    const ev = this.o.events;
    return {
      onAudio: (b: Uint8Array) => { if (live()) ev.onAudio(b); },
      onText: (t: string, r: "user" | "model") => { if (!live()) return; this.record(r, t); ev.onText(t, r); },
      onInterrupted: () => { if (live()) ev.onInterrupted(); },
      onTurnComplete: () => {},
      onToolCalls: (calls: ToolCallReq[]) => {
        if (!live()) return;
        if (this.o.pilotTools) {
          const guard = this.pilotGeneration?.guard;
          if (guard?.isCurrent()) void this.runPilotCalls(gen, calls, this.o.pilotTools, guard);
        } else {
          void this.runCalls(gen, calls);
        }
      },
      onResumeHandle: (h: string) => { if (live()) this.handle = h; },
      onGoAway: () => this.reconnect(gen, "server goAway"),
      onError: (e: unknown) => this.onFailure(gen, e),
      onClose: (r: string) => this.onFailure(gen, new Error(redactSecrets(r || "connection closed"))),
    };
  }

  private async runPilotCalls(gen: number, calls: ToolCallReq[], pilot: LivePilotTools, guard: LivePilotGuard) {
    const results: ToolResp[] = [];
    for (const c of calls) {
      if (!guard.isCurrent()) return;
      let result: ToolResp;
      try {
        result = pilot.tools.get(c.name)
          ? await pilot.execute(c, guard)
          : { id: c.id, name: c.name, output: "Tool unavailable in the workspace pilot.", isError: true };
      } catch (e) {
        result = { id: c.id, name: c.name, output: errText(e), isError: true };
      }
      if (!guard.isCurrent()) return;
      // Keep correlation transport-owned. A late result is never forwarded to the replacement connection.
      results.push({ ...result, id: c.id, name: c.name });
      this.o.events.onToolStatus?.(c.name, result.isError ? "error" : "done");
    }
    if (!guard.isCurrent()) return;
    try { this.transport?.sendToolResponses(results); } catch (e) { this.onFailure(gen, e); }
  }

  private async runCalls(gen: number, calls: ToolCallReq[]) {
    const results: ToolResp[] = [];
    for (const c of calls) results.push(await this.runCall(c));
    if (gen !== this.gen || this.closed) return; // session replaced; response would be orphaned
    try { this.transport?.sendToolResponses(results); } catch (e) { this.onFailure(gen, e); }
  }

  private async runCall(c: ToolCallReq): Promise<ToolResp> {
    const { tools, permissions, ctx, events } = this.o;
    const fail = (output: string, status: "denied" | "error"): ToolResp => {
      events.onToolStatus?.(c.name, status);
      return { id: c.id, name: c.name, output, isError: true };
    };
    const tool = tools.get(c.name);
    if (!tool) return fail(`Unknown tool: ${c.name}`, "error");
    const parsed = tool.schema.safeParse(c.args);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.message}`, "error");
    try {
      if (!(await permissions.check(tool, parsed.data))) return fail("User denied this action.", "denied");
      events.onToolStatus?.(c.name, "run");
      const output = await tool.run(parsed.data, ctx);
      events.onToolStatus?.(c.name, "done");
      return { id: c.id, name: c.name, output };
    } catch (e) {
      return fail(errText(e), "error");
    }
  }
}

export function liveOptionsFromEnv(env = process.env): Pick<LiveOptions, "keys" | "models"> {
  const split = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const keys = split(env.GEMINI_API_KEYS || env.GEMINI_API_KEY);
  const models = split(env.COATCARD_LIVE_MODELS);
  return { keys, models: models.length ? models : ["gemini-3.8-live", "gemini-3.8-live-extended-thinking"] };
}
