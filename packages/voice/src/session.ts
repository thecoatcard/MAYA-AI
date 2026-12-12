import { applyPatch, PLAN_ONLY_TOOLS, redactError, redactSecrets, registerSecret, type Outcome, type Permissions, type ToolContext, ToolRegistry } from "@coatcard/core";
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
export interface LiveOptions {
  keys: string[]; models: string[];
  system: string | (() => string);
  tools: ToolRegistry; permissions: Permissions; ctx: ToolContext;
  events: LiveEvents;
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
const MAX_AUTO_CONTINUES = 8;
const CONTINUE_PROMISE_RE = /\b(proceed|will now|moving on|notify you|as soon as|remaining|continue working)\b/i;
const AUTO_CONTINUE_PROMPT =
  "[System: Nothing runs in the background after you speak. Execute the next pending todo step using tools right now (e.g. create_pdf, write_file, spawn_agent, todo_write). Do not speak progress updates until all todos are completed or you need ask_user.]";
const DENIED = "User denied this action.";
const reviseText = (scope: string, text: string) =>
  `The user did NOT approve sending yet and asked for changes (scope: ${scope}): "${text}". Revise the email accordingly - for design/theme changes keep the content, for content changes keep the style unless told otherwise - then call gmail_preview again and request approval with gmail_send. Do not send without a new approval.`;
const errText = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));

export class LiveSession {
  private picker: LiveSlotPicker;
  private transport?: LiveTransport;
  private slot?: LiveSlot;
  private gen = 0;
  private closed = false;
  private connecting = false;
  private pendingReconnect?: { gen: number; reason: string };
  private pendingModeRefresh = false;
  private unsubMode?: () => void;
  private incompleteTodos = false;
  private inFlightCalls = 0;
  private ranExecutionToolThisTurn = false;
  private askedUserThisTurn = false;
  private autoContinueCount = 0;
  private modelTextThisTurn = "";
  private handle?: string;
  private turns: Turn[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private factory: TransportFactory;

  private constructor(private o: LiveOptions) {
    o.keys.forEach(registerSecret);
    this.picker = new LiveSlotPicker(o.keys, o.models, o.now);
    this.factory = o.transport ?? geminiTransport;
    this.unsubMode = o.permissions.modes?.subscribe(() => {
      if (this.closed) return;
      this.pendingModeRefresh = true;
      this.reconnect(this.gen, "permission mode changed");
    });
  }

  static async start(opts: LiveOptions): Promise<LiveSession> {
    if (!opts.keys.length || !opts.models.length) throw new Error("No Gemini keys/models configured");
    const s = new LiveSession(opts);
    const ok = await s.connect("start", false);
    if (!ok) {
      s.unsubMode?.();
      s.unsubMode = undefined;
      throw new Error("Could not open a Gemini Live session on any key/model");
    }
    return s;
  }

  sendAudio(pcm16k: Uint8Array) {
    try { this.transport?.sendAudio(pcm16k); } catch (e) { this.onFailure(this.gen, e); }
  }
  sendText(text: string) {
    this.autoContinueCount = 0;
    this.modelTextThisTurn = "";
    this.record("user", text);
    try { this.transport?.sendText(text); } catch (e) { this.onFailure(this.gen, e); }
  }
  setIncompleteTodos(hasIncomplete: boolean): void {
    this.incompleteTodos = hasIncomplete;
    if (!hasIncomplete) this.autoContinueCount = 0;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.gen++;
    clearTimeout(this.timer);
    this.unsubMode?.();
    this.unsubMode = undefined;
    this.transport?.close();
    this.o.events.onClose("closed");
  }

  private resolveSystem(): string {
    return typeof this.o.system === "function" ? this.o.system() : this.o.system;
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
    const modeRefresh = this.pendingModeRefresh;
    this.pendingModeRefresh = false;
    let waited = 0;
    for (;;) {
      if (this.closed) return false;
      const slot = this.picker.next();
      if (!slot) {
        const w = this.picker.waitMs();
        if (!Number.isFinite(w) || waited + w > maxWait) return false;
        await sleep(w);
        waited += w;
        continue;
      }
      const gen = ++this.gen;
      const useHandle = !modeRefresh && this.handle && slot.model === prevModel ? this.handle : undefined;
      const plan = this.o.permissions.modes?.get() === "plan";
      const tools = this.o.tools.specs().filter((s) => plan || !PLAN_ONLY_TOOLS.includes(s.name));
      try {
        const t = await this.openTransport({
          key: slot.key, model: slot.model, system: this.resolveSystem(), tools, resumeHandle: useHandle,
          handlers: this.handlers(gen),
        });
        if (this.closed || gen !== this.gen) { t.close(); return false; }
        this.transport = t;
        this.slot = slot;
        if (!useHandle) this.handle = undefined;
        if (isReconnect) {
          if (!useHandle) { const s = this.summary(); if (s) t.sendText(s); }
          this.o.events.onReconnect?.({ from, to: slot.id, reason });
        }
        this.armTimer(gen);
        return true;
      } catch (e) {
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
    if (this.connecting) { this.pendingReconnect = { gen, reason }; return; }
    clearTimeout(this.timer);
    const old = this.transport;
    this.transport = undefined;
    this.ranExecutionToolThisTurn = false;
    this.askedUserThisTurn = false;
    this.modelTextThisTurn = "";
    this.gen++; // invalidate old transport events
    this.connecting = true;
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

  private handlers(gen: number) {
    const live = () => gen === this.gen && !this.closed;
    const ev = this.o.events;
    return {
      onAudio: (b: Uint8Array) => { if (live()) ev.onAudio(b); },
      onText: (t: string, r: "user" | "model") => {
        if (!live()) return;
        if (r === "user") {
          this.autoContinueCount = 0;
          this.modelTextThisTurn = "";
        } else {
          this.modelTextThisTurn += t;
        }
        this.record(r, t);
        ev.onText(t, r);
      },
      onInterrupted: () => { if (live()) ev.onInterrupted(); },
      onTurnComplete: () => {
        if (!live()) return;
        const shouldContinue =
          this.inFlightCalls === 0 &&
          !this.askedUserThisTurn &&
          this.incompleteTodos &&
          (!this.ranExecutionToolThisTurn || CONTINUE_PROMISE_RE.test(this.modelTextThisTurn)) &&
          this.autoContinueCount < MAX_AUTO_CONTINUES;
        this.ranExecutionToolThisTurn = false;
        this.askedUserThisTurn = false;
        this.modelTextThisTurn = "";
        if (shouldContinue) {
          this.autoContinueCount++;
          try { this.transport?.sendText(AUTO_CONTINUE_PROMPT); } catch (e) { this.onFailure(gen, e); }
        }
      },
      onToolCalls: (calls: ToolCallReq[]) => { if (live()) void this.runCalls(gen, calls); },
      onResumeHandle: (h: string) => { if (live()) this.handle = h; },
      onGoAway: () => this.reconnect(gen, "server goAway"),
      onError: (e: unknown) => this.onFailure(gen, e),
      onClose: (r: string) => this.onFailure(gen, new Error(redactSecrets(r || "connection closed"))),
    };
  }

  private async runCalls(gen: number, calls: ToolCallReq[]) {
    const results: ToolResp[] = [];
    this.inFlightCalls++;
    try {
      for (const c of calls) results.push(await this.runCall(c));
    } finally {
      this.inFlightCalls = Math.max(0, this.inFlightCalls - 1);
    }
    if (gen !== this.gen || this.closed) return; // session replaced; response would be orphaned
    try { this.transport?.sendToolResponses(results); } catch (e) { this.onFailure(gen, e); }
  }

  private async runCall(c: ToolCallReq): Promise<ToolResp> {
    const { tools, permissions, events } = this.o;
    const fail = (output: string, status: "denied" | "error"): ToolResp => {
      events.onToolStatus?.(c.name, status);
      return { id: c.id, name: c.name, output, isError: true };
    };
    const tool = tools.get(c.name);
    if (!tool) return fail(`Unknown tool: ${c.name}`, "error");
    const parsed = tool.schema.safeParse(c.args);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.message}`, "error");
    if (PLAN_ONLY_TOOLS.includes(tool.name) && permissions.modes?.get() !== "plan") {
      return fail(`${tool.name} is only available in plan mode.`, "error");
    }
    const ctx: ToolContext = {
      ...this.o.ctx,
      trustedWorkspace: this.o.ctx.trustedWorkspace ?? permissions.trustedWorkspace,
      markUntrusted: (source) => {
        permissions.markTainted(source);
        this.o.ctx.markUntrusted?.(source);
      },
    };
    try {
      const outcome: Outcome = await permissions.decide(tool, parsed.data, undefined, ctx);
      if (!outcome.allowed) {
        if (outcome.blocked) return fail(outcome.blocked, "error");
        if (outcome.revise) {
          return { id: c.id, name: c.name, output: reviseText(outcome.revise.scope, outcome.revise.text) };
        }
        return fail(DENIED, "denied");
      }
      let args = parsed.data;
      let edited = "";
      if (outcome.patch) {
        const ap = applyPatch(tool, parsed.data, outcome.patch);
        if (!ap.ok) return fail(ap.error, "error");
        args = ap.args;
        edited = `\n[Approved with the user's edits; final ${(tool.editable ?? []).filter((k) => (args as any)[k] !== undefined).map((k) => `${k}=${(args as any)[k]}`).join(", ")}.]`;
      }
      if (tool.name === "ask_user" || tool.name === "exit_plan_mode") {
        this.askedUserThisTurn = true;
      }
      events.onToolStatus?.(c.name, "run");
      const output = await tool.run(args, ctx);
      if (tool.name === "todo_write" && Array.isArray((args as any)?.todos)) {
        const hasIncomplete = (args as { todos: Array<{ status?: string }> }).todos.some((t) => t?.status !== "completed");
        this.setIncompleteTodos(hasIncomplete);
      } else if (tool.name !== "todo_write" && tool.name !== "display_notes" && tool.name !== "ask_user" && tool.name !== "exit_plan_mode") {
        this.ranExecutionToolThisTurn = true;
      }
      if (
        tool.untrusted ||
        tool.risk === "external" ||
        tool.name === "web_search" ||
        tool.name === "web_fetch" ||
        tool.name === "read_document" ||
        tool.name.startsWith("mcp__") ||
        tool.name.startsWith("composio_") ||
        tool.name.startsWith("gmail_") ||
        tool.name.startsWith("gh_") ||
        tool.name.startsWith("notion_")
      ) {
        ctx.markUntrusted?.(tool.name);
      }
      events.onToolStatus?.(c.name, "done");
      return { id: c.id, name: c.name, output: output + edited };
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
