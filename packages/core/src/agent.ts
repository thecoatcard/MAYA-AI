import { z } from "zod";
import type { Message, ModelProvider, Part, StreamDelta, ToolContext, ToolSpec, Usage } from "./types.js";
import type { ToolRegistry } from "./registry.js";
import { applyPatch, touchedPaths, type ApprovedBy, type Outcome, type Permissions } from "./permissions.js";
import { repairHistory } from "./repair.js";
import { redactSecrets } from "./redact.js";
import { compactHistory, isCompactedHistoryTainted, type CompactionOptions } from "./compaction.js";
import type { CheckpointStore } from "./checkpoints.js";
import { isSmallTalk, looksComplex, truncateOutput } from "./prompt.js";
import { forModel, type ImagePart } from "./images.js";

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface AgentOptions {
  model: ModelProvider;
  tools: ToolRegistry;
  permissions: Permissions;
  system: string;
  ctx: ToolContext;
  maxSteps?: number;
  onText?: (text: string) => void;
  /** When set (and the model supports streaming), replies stream through this instead of onText. */
  onDelta?: (d: StreamDelta) => void;
  onTool?: (name: string, args: unknown, status: "run" | "denied" | "error", callId?: string) => void;
  /** A tool call was received (before the permission check, so waiting for permission counts toward its duration). */
  onToolStart?: (name: string, args: unknown, callId: string) => void;
  /** A tool call finished (ok, failed, or denied). `ms` includes any wait for permission. */
  onToolEnd?: (name: string, args: unknown, info: { ok: boolean; ms: number; error?: string; denied?: boolean; revised?: boolean; feedback?: string; approvedBy?: ApprovedBy }, callId?: string) => void;
  /** Non-fatal operational warnings, such as unavailable undo snapshots. */
  onWarning?: (message: string) => void;
  /** Thought summary of the current model reply: cumulative text so far; final=true once with the complete text. */
  onThought?: (text: string, final: boolean) => void;
  /** Called once per model reply (after its text/thought callbacks) with token usage ({} if unreported), the model call's duration and its time-to-first-token. */
  onUsage?: (u: Usage, info: { ms: number; ttftMs?: number }) => void;
  /** Request a higher thinking budget. Boolean or a getter evaluated per model call; `send(text, {thinking})` overrides. */
  thinking?: boolean | (() => boolean);
  /** Called whenever the model updates its todo list via todo_write. */
  onTodos?: (todos: Todo[]) => void;
  /** Context compaction; enabled by default (~80k estimated tokens incl. system + tool specs). Pass false to disable. */
  compaction?: CompactionOptions | false;
  /** Max read-only tool calls run concurrently within one model reply. Default 4; 1 = fully sequential. */
  maxParallelTools?: number;
  /** Tools that never run concurrently with others (they may prompt for permission themselves). Default ["spawn_agent", "ask_user"]. */
  serialTools?: string[];
  /** Tool outputs longer than this are stored head+tail in history. Default 12000 chars; 0 = never truncate. */
  maxToolOutputChars?: number;
  /** Raise thinking to HIGH automatically for clearly complex turns, and send the cheap budget otherwise (default true). */
  autoThinking?: boolean;
  /** Send no tool schemas for bare greetings in a tool-free conversation (default true). */
  fastPath?: boolean;
  /** Snapshot files before a file-modifying tool runs (one checkpoint per send()); sub-agents inherit it through ctx.checkpoint. */
  checkpoints?: CheckpointStore;
}

/** Tools that exist only while plan mode is active (not advertised and refused otherwise). */
export const PLAN_ONLY_TOOLS: readonly string[] = ["exit_plan_mode"];

const DENIED = "User denied this action.";
/** Revision rounds per user turn that do not consume maxSteps; beyond this the model is told to stop and ask the user. */
export const MAX_REVISIONS = 8;
const reviseText = (scope: string, text: string) =>
  `The user did NOT approve sending yet and asked for changes (scope: ${scope}): "${text}". Revise the email accordingly - for design/theme changes keep the content, for content changes keep the style unless told otherwise - then call gmail_preview again and request approval with gmail_send. Do not send without a new approval.`;
const reviseLimitText = (text: string) =>
  `The user again asked for changes ("${text}"), but the limit of ${MAX_REVISIONS} revision rounds for this request has been reached. Do not revise or send anything now: stop, tell the user where things stand and ask in chat what they want to do next.`;

export const todoSchema = z.object({
  todos: z.array(z.object({ content: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })),
});

const TODO_SPEC: ToolSpec = {
  name: "todo_write",
  description: "Create/replace the whole task list for multi-step work. Keep exactly one item in_progress. Mark each item completed immediately when it is done (do not batch), and set the next one in_progress, by calling this again with the full updated list.",
  parameters: z.toJSONSchema(todoSchema) as Record<string, unknown>,
};

/** Progress nudge: tool rounds without todo_write before a reminder, minimum rounds between reminders, and the per-turn cap. */
export const TODO_NUDGE_AFTER = 3;
export const TODO_NUDGE_MAX = 3;
const todoReminder = (todos: Todo[]) =>
  `\n\n[Reminder: update the todo list (mark finished items completed, set the next one in_progress) with todo_write. Current list: ${todos.map((t) => `${t.status === "completed" ? "[x]" : t.status === "in_progress" ? "[~]" : "[ ]"} ${t.content.slice(0, 80)}`).join("; ")}]`;

type Call = Extract<Part, { type: "call" }>;
const byName = (a: ToolSpec, b: ToolSpec) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export class Agent {
  readonly history: Message[] = [];
  todos: Todo[] = [];
  private ctrl?: AbortController;
  private permLock: Promise<unknown> = Promise.resolve();
  private truncated = new Set<string>();
  private revisions = 0;
  private revised = new Map<string, string>();
  private specCache?: { src: ToolSpec[]; plan: boolean; specs: ToolSpec[]; tokens: number };
  private approved = new Map<string, ApprovedBy>();
  constructor(private o: AgentOptions) {}

  /** Whether this agent/session has been tainted by untrusted content. */
  get tainted(): boolean {
    return this.o.permissions.isTainted();
  }

  /** Reasons why this session was marked tainted. */
  get taintReasons(): string[] {
    return this.o.permissions.getTaintReasons();
  }

  /** Restore or clear taint state (e.g. on session load or new session). */
  restoreTainted(v: boolean, reasons?: string[]): void {
    this.o.permissions.restoreTainted(v, reasons);
  }

  /** Update workspace trust on this agent's permissions. */
  setTrustedWorkspace(trusted: boolean): void {
    this.o.permissions.setTrustedWorkspace(trusted);
  }

  /** Subscribe to taint state/reason changes. */
  subscribeTaint(fn: (tainted: boolean, reasons: string[]) => void): () => void {
    return this.o.permissions.subscribeTaint(fn);
  }

  /** Mark this agent/session as tainted by untrusted content. */
  markTainted(reason?: string): void {
    this.o.permissions.markTainted(reason);
  }

  /** Cancel the in-flight send(). */
  abort() {
    this.ctrl?.abort(new Error("Aborted"));
  }

  /** Run one user turn to completion (model <-> tools loop). Returns the final text. */
  async send(text: string, opts: { thinking?: boolean; /** Validated images (see decodeImages/imagePart) attached to this user message. */ images?: ImagePart[] } = {}): Promise<string> {
    const ctrl = (this.ctrl = new AbortController());
    const signal = this.o.ctx.signal ? AbortSignal.any([this.o.ctx.signal, ctrl.signal]) : ctrl.signal;
    const ctx: ToolContext = {
      ...this.o.ctx,
      trustedWorkspace: this.o.ctx.trustedWorkspace ?? this.o.permissions.trustedWorkspace,
      signal,
      markUntrusted: (source) => {
        this.o.permissions.markTainted(source);
        this.o.ctx.markUntrusted?.(source);
      },
    };
    if (isCompactedHistoryTainted(this.history)) this.o.permissions.markTainted("compaction");
    if (opts.images?.length) this.o.permissions.markTainted("image");
    const cps = this.o.checkpoints;
    if (cps) {
      const turn = cps.begin(text);
      ctx.checkpoint = (paths) => turn.snapshot(paths);
    }
    const check = () => {
      if (signal.aborted) throw new Error("Aborted");
    };
    // A previous turn may have died mid-flight (or the session was resumed): make the history valid first.
    repairHistory(this.history);
    this.revisions = 0;
    this.history.push({ role: "user", parts: [{ type: "text", text }, ...(opts.images ?? [])] });
    try {
      return await this.loop(ctx, signal, check, opts.thinking, text);
    } finally {
      // Whatever happened (abort, API failure, max steps), never leave a call without its result.
      repairHistory(this.history);
      if (this.ctrl === ctrl) this.ctrl = undefined;
    }
  }

  /** Tool specs incl. todo_write, sorted by name and cached (byte-stable request prefix). */
  private allSpecs() {
    const src = this.o.tools.specs();
    const plan = this.o.permissions.modes?.get() === "plan";
    if (this.specCache?.src !== src || this.specCache.plan !== plan) {
      const specs = [...src.filter((s) => plan || !PLAN_ONLY_TOOLS.includes(s.name)), TODO_SPEC].sort(byName);
      this.specCache = { src, plan, specs, tokens: Math.ceil(JSON.stringify(specs).length / 4) };
    }
    return this.specCache;
  }

  /** History as sent to the model: provider-native payloads (thought signatures) are kept for the current turn only. */
  private requestMessages(): Message[] {
    const h = this.history;
    let start = h.length - 1;
    while (start > 0 && !(h[start].role === "user" && h[start].parts.some((p) => p.type === "text"))) start--;
    // Only the most recent images are re-sent (older ones become a text placeholder); the framing note marks them as untrusted.
    return forModel(h.map((m, i) => {
      if (i >= start || m.raw === undefined) return m;
      const { raw: _raw, ...rest } = m;
      return rest;
    }));
  }

  private async loop(ctx: ToolContext, signal: AbortSignal, check: () => void, thinkingOpt: boolean | undefined, userText: string): Promise<string> {
    const { model } = this.o;
    const maxSteps = this.o.maxSteps ?? 25;
    let empties = 0;
    let sinceTodo = 0; // tool rounds since the last todo_write
    let sinceNudge = Infinity; // tool rounds since the last reminder
    let nudges = 0;
    let failedCall = false; // any tool call this turn failed or was denied
    for (let step = 0; step < maxSteps; step++) {
      check();
      const system = this.o.system;
      const all = this.allSpecs();
      const fast = step === 0 && this.o.fastPath !== false && isSmallTalk(userText, this.history.slice(0, -1));
      if (this.o.compaction !== false) {
        await compactHistory(this.history, model, { overheadTokens: Math.ceil(system.length / 4) + (fast ? 0 : all.tokens), ...(this.o.compaction || {}), tainted: this.o.permissions.isTainted() || !!(this.o.compaction && this.o.compaction.tainted) }, signal);
      }
      const asked = thinkingOpt ?? (typeof this.o.thinking === "function" ? this.o.thinking() : this.o.thinking);
      // HIGH only when asked for or clearly complex; everything else gets the cheap budget.
      const auto = this.o.autoThinking !== false;
      const th: boolean | undefined = asked === true || (auto && looksComplex(userText, this.todos.length, step)) ? true : auto ? false : asked;
      const streaming = !!(this.o.onDelta && model.stream);
      let tFirst: number | undefined;
      const t0 = Date.now();
      const req = {
        system,
        messages: this.requestMessages(),
        tools: fast ? [] : all.specs,
        signal,
        ...(th !== undefined ? { thinking: th } : {}),
        onFirstChunk: () => { tFirst ??= Date.now() - t0; },
      };
      let thoughtAcc = "";
      const onDelta = (d: StreamDelta) => {
        if (d.type === "thought") { thoughtAcc += d.text; this.o.onThought?.(thoughtAcc, false); return; }
        if (d.type === "reset") thoughtAcc = "";
        this.o.onDelta!(d);
      };
      const reply = streaming ? await model.stream!(req, onDelta) : await model.generate(req);
      const modelMs = Date.now() - t0;
      const ttftMs = tFirst ?? modelMs;
      check();

      // An empty reply (no parts, or only thoughts) must never enter history: the API rejects empty content.
      if (reply.parts.length === 0) {
        if (++empties <= 1) { step--; continue; } // one free retry
        throw new Error(`Model returned an empty reply${reply.finishReason ? ` (${reply.finishReason})` : ""}.`);
      }
      this.history.push(reply);

      let out = reply.parts.filter((p) => p.type === "text").map((p) => (p as any).text).join("");
      const calls = reply.parts.filter((p): p is Call => p.type === "call");
      if (calls.length === 0) {
        if (reply.finishReason === "MAX_TOKENS") out += "\n\n[Reply truncated: the model hit its output limit.]";
        else if (!out && reply.finishReason && reply.finishReason !== "STOP") out = `[No reply text: ${reply.finishReason}]`;
        if (out && !streaming) this.o.onText?.(out);
        this.replyDone(reply, modelMs, ttftMs);
        if (out && reply.finishReason !== "MAX_TOKENS") this.finishTodos(failedCall);
        return out;
      }
      if (out && !streaming) this.o.onText?.(out);
      this.replyDone(reply, modelMs, ttftMs);

      // Consecutive read-only calls run concurrently (bounded); every other call runs alone, in order, and acts as a
      // barrier. Permission checks go through one lock so prompts never interleave. Results keep call order.
      const results: Part[] = [];
      this.history.push({ role: "user", parts: results });
      const limit = Math.max(1, this.o.maxParallelTools ?? 4);
      const revisionsBefore = this.revisions;
      for (let i = 0; i < calls.length; ) {
        check();
        let j = i;
        while (limit > 1 && j < calls.length && this.parallelSafe(calls[j])) j++;
        if (j - i >= 2) {
          const out = new Array<Part | undefined>(j - i);
          try {
            await this.runBatch(calls.slice(i, j), ctx, limit, signal, out);
          } finally {
            // Even on abort: keep the contiguous prefix of finished results, in call order (repairHistory answers the rest).
            for (const p of out) { if (!p) break; results.push(p); }
          }
          check();
          i = j;
        } else {
          results.push(await this.runCall(calls[i], ctx));
          i++;
        }
      }
      // Revision rounds are the user steering, not the model looping: they do not use up maxSteps (bounded by MAX_REVISIONS).
      if (this.revisions > revisionsBefore && this.revisions <= MAX_REVISIONS) step--;
      if (results.some((p) => p.type === "result" && p.isError)) failedCall = true;
      // Progress nudge: models forget to update the checklist. The reminder rides on the last tool result (data the
      // model sees), never the system prompt, so the cache-stable prefix is untouched. Not in plan mode; capped.
      if (calls.some((c) => c.name === "todo_write")) { sinceTodo = 0; sinceNudge = Infinity; } else { sinceTodo++; sinceNudge++; }
      if (this.todos.some((t) => t.status !== "completed") && sinceTodo >= TODO_NUDGE_AFTER && sinceNudge >= TODO_NUDGE_AFTER && nudges < TODO_NUDGE_MAX && this.o.permissions.modes?.get() !== "plan") {
        const last = results[results.length - 1];
        if (last?.type === "result") { last.output += todoReminder(this.todos); nudges++; sinceNudge = 0; }
      }
    }
    throw new Error("Stopped: max steps reached");
  }

  /**
   * Clean turn end (final answer, no abort/error): do not leave a stale spinner. Choice: if no tool call failed and
   * we are not in plan mode, items still in_progress are marked completed (the model just delivered its answer);
   * pending items stay pending (we cannot claim work nobody started). Emits only when something changed.
   */
  private finishTodos(failedCall: boolean) {
    if (failedCall || this.o.permissions.modes?.get() === "plan") return;
    if (!this.todos.some((t) => t.status === "in_progress")) return;
    this.todos = this.todos.map((t) => (t.status === "in_progress" ? { ...t, status: "completed" as const } : t));
    this.o.onTodos?.(this.todos);
  }

  private parallelSafe(c: Call): boolean {
    const t = this.o.tools.get(c.name);
    return !!t && t.risk === "read" && !(this.o.serialTools ?? ["spawn_agent", "ask_user"]).includes(c.name);
  }

  private async runBatch(batch: Call[], ctx: ToolContext, limit: number, signal: AbortSignal, out: Array<Part | undefined>): Promise<void> {
    let next = 0;
    const worker = async () => {
      for (;;) {
        const k = next++;
        if (k >= batch.length || signal.aborted) return;
        out[k] = await this.runCall(batch[k], ctx);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, batch.length) }, worker));
  }

  private replyDone(reply: Message, modelMs: number, ttftMs: number) {
    if (reply.thoughts) this.o.onThought?.(reply.thoughts, true);
    this.o.onUsage?.(reply.usage ?? {}, { ms: modelMs, ttftMs });
  }

  /** Oversized output is kept head+tail in history; repeating the exact same call returns (a much larger slice of) the full text. */
  private clip(c: Call, output: string): string {
    const cap = this.o.maxToolOutputChars ?? 12_000;
    if (!cap || output.length <= cap) return output;
    const key = `${c.name}:${JSON.stringify(c.args)}`;
    if (this.truncated.has(key)) return truncateOutput(output, Math.max(cap * 5, 60_000));
    this.truncated.add(key);
    return truncateOutput(output, cap);
  }

  private async runCall(c: Call, ctx0: ToolContext): Promise<Part> {
    // Per-call ctx: live tool output is tagged with the call id so the UI can attach it to the right step.
    const ctx: ToolContext = ctx0.onOutput ? { ...ctx0, onOutput: (ch) => ctx0.onOutput!(ch, c.id) } : ctx0;
    const t0 = Date.now();
    this.o.onToolStart?.(c.name, c.args, c.id);
    const part = await this.runCall1(c, ctx);
    const err = part.type === "result" && part.isError ? part.output : undefined;
    const denied = part.type === "result" && part.isError && part.output === DENIED;
    const rev = this.revised.get(c.id);
    this.revised.delete(c.id);
    const by = this.approved.get(c.id);
    this.approved.delete(c.id);
    this.o.onToolEnd?.(c.name, c.args, { ok: !err, ms: Date.now() - t0, ...(err ? { error: err.slice(0, 500) } : {}), ...(denied ? { denied: true } : {}), ...(rev ? { revised: true, feedback: rev } : {}), ...(by ? { approvedBy: by } : {}) }, c.id);
    return part;
  }

  private async runCall1(c: Call, ctx: ToolContext): Promise<Part> {
    const { tools, permissions } = this.o;
    const fail = (output: string, status: "denied" | "error"): Part => {
      this.o.onTool?.(c.name, c.args, status, c.id);
      return { type: "result", id: c.id, name: c.name, output, isError: true };
    };
    if (c.name === "todo_write" && !tools.get("todo_write")) {
      const p = todoSchema.safeParse(c.args);
      if (!p.success) return fail(`Invalid arguments: ${p.error.message}`, "error");
      this.todos = p.data.todos;
      this.o.onTool?.(c.name, p.data, "run", c.id);
      this.o.onTodos?.(this.todos);
      return { type: "result", id: c.id, name: c.name, output: `Todos updated (${this.todos.length}).` };
    }
    const tool = tools.get(c.name);
    if (!tool) return fail(`Unknown tool: ${c.name}`, "error");
    const parsed = tool.schema.safeParse(c.args);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.message}`, "error");
    if (PLAN_ONLY_TOOLS.includes(tool.name) && permissions.modes?.get() !== "plan") return fail(`${tool.name} is only available in plan mode.`, "error");
    // One permission prompt at a time, in call order, even while read-only tools run concurrently.
    const gate = this.permLock.then(async () => {
      let preview;
      if (tool.preview && (permissions.needsApproval?.(tool, parsed.data, ctx) ?? true)) {
        try { preview = await tool.preview(parsed.data, ctx); } catch { preview = undefined; }
      }
      return permissions.decide(tool, parsed.data, preview, ctx);
    });
    this.permLock = gate.catch(() => {});
    const outcome: Outcome = await gate;
    if (!outcome.allowed) {
      if (outcome.blocked) return fail(outcome.blocked, "error");
      if (outcome.revise) {
        const n = ++this.revisions;
        this.revised.set(c.id, outcome.revise.text);
        // Not an error: the model must see this as the (non-failing) result of the call and carry on.
        return { type: "result", id: c.id, name: c.name, output: n > MAX_REVISIONS ? reviseLimitText(outcome.revise.text) : reviseText(outcome.revise.scope, outcome.revise.text) };
      }
      return fail(DENIED, "denied");
    }
    let args = parsed.data;
    let edited = "";
    if (outcome.patch) {
      const ap = applyPatch(tool, parsed.data, outcome.patch);
      if (!ap.ok) return fail(ap.error, "error");
      args = ap.args;
      edited = `
[Approved with the user's edits; final ${(tool.editable ?? []).filter((k) => (args as any)[k] !== undefined).map((k) => `${k}=${(args as any)[k]}`).join(", ")}.]`;
    }
    if (outcome.approvedBy) this.approved.set(c.id, outcome.approvedBy);
    try {
      const touched = ctx.checkpoint ? touchedPaths(tool, args, ctx) : [];
      let checkpointNote = "";
      if (touched.length) {
        try { await ctx.checkpoint!(touched); }
        catch {
          checkpointNote = " [Warning: checkpoint capture failed; no undo is available for this change.]";
          try { this.o.onWarning?.("Checkpoint capture failed; no undo is available for this change."); } catch { /* diagnostics must not prevent the approved tool from running */ }
        }
      }
      this.o.onTool?.(c.name, args, "run", c.id);
      const resultText = await tool.run(args, ctx);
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
      return { type: "result", id: c.id, name: c.name, output: this.clip(c, resultText) + edited + checkpointNote };
    } catch (e) {
      return fail(redactSecrets(e instanceof Error ? e.message : String(e)), "error");
    }
  }
}
