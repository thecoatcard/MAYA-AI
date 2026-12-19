import type { Usage } from "@coatcard/core";
import { redactSecrets } from "@coatcard/tools-fs";
import { summarizeArgs } from "./activity.js";

export type StepStatus = "running" | "done" | "error" | "denied" | "unreported";
export type TurnOutcome = "completed" | "failed" | "cancelled" | "interrupted" | "connection-required";
export interface Step {
  turnId: string;
  id: string;
  kind: "thinking" | "tool";
  tool?: string;
  title: string;
  detail?: string;
  status: StepStatus;
  startedAt: number;
  endedAt?: number;
  /** Why the tool ran without asking (additive): a permission mode, a stored rule, or the user's approval. */
  approvedBy?: "mode:auto-edit" | "mode:allow-all" | "rule" | "user";
}
export type Emit = (event: string, data: unknown) => void;

const DETAIL_MAX = 200;
const THOUGHT_MAX = 8000;
const THOUGHT_THROTTLE_MS = 120;
const PRIMARY = ["path", "file_path", "filepath", "query", "command", "cmd", "url", "q", "name", "to", "repo"];

/** Short, redacted description of tool args: the primary field (path/query/command...) first 200 chars; never bulk content. */
export function stepDetail(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  for (const k of PRIMARY) {
    const v = a[k];
    if (typeof v === "string" && v.trim()) return redactSecrets(v.replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX));
  }
  const s = summarizeArgs(args, DETAIL_MAX);
  return s || undefined;
}

/** Tracks one chat turn: emits turn.start / step / turn.end. */
export class TurnTracker {
  readonly startedAt: number;
  private steps = new Map<string, Step>();
  private seq = 0;
  private thinking?: Step;
  private lastThoughtEmit = 0;
  private turns = 0;
  private outTokens = 0;
  private modelMs = 0;
  private hasReported = false;
  private hasEstimate = false;
  private hasUnknown = false;
  private hasUntimedReply = false;
  private replyChars = 0;
  private thoughtChars = 0;
  private observedInputTokens: number | undefined;
  private observedThoughtTokens: number | undefined;
  private cachedTokens: number | undefined;
  private ttftMs: number | undefined;
  private interruptedUsage: Usage = {};
  private lastMark: number;
  private ended = false;
  private stopRequested = false;
  private executionClosed = false;
  private timings: Record<string, number> = {};
  private latest = "";
  private recentFailure = false;
  get update() { return this.latest; }
  get toolFailed() { return this.recentFailure; }
  measure(stage: string, ms: number) {
    if (!this.ended && Number.isFinite(ms)) this.timings[stage] = (this.timings[stage] ?? 0) + Math.max(0, Math.round(ms));
  }
  progress(phase: string, message: string, rows?: unknown[]) {
    if (this.ended || this.cancelled || (!rows && this.latest === message)) return;
    this.latest = message;
    this.emit("turn.progress", { turnId: this.id, sessionId: this.sessionId, phase, message, ...(rows ? { rows } : {}) });
  }

  constructor(readonly id: string, private emit: Emit, private now: () => number = Date.now, private sessionId?: string) {
    this.startedAt = this.lastMark = now();
    emit("turn.start", { turnId: id, startedAt: this.startedAt, ...(sessionId ? { sessionId } : {}) });
  }

  closeExecution() { this.executionClosed = true; }
  get canCancel() { return !this.executionClosed && !this.ended; }
  markCancelled() { if (this.canCancel) this.stopRequested = true; }
  get cancelled() { return this.stopRequested; }
  get hasModelReply() { return this.turns > 0; }

  private put(s: Step) {
    if (this.ended) return;
    this.steps.set(s.id, s);
    this.emit("step", { ...s });
  }

  /** Characters of reply text/thoughts since the last reply boundary (used to estimate tokens when usage is missing). */
  addChars(n: number) { this.replyChars += n; }
  discardReplyEstimate() { this.replyChars = 0; this.thoughtChars = 0; }

  thought(text: string, final: boolean) {
    const t = this.now();
    let s = this.thinking;
    if (!s) {
      s = this.thinking = { turnId: this.id, id: `${this.id}-think-${++this.seq}`, kind: "thinking", title: "Thinking", status: "running", startedAt: final ? this.lastMark : t };
      // streaming: the step starts when thoughts start; non-streaming: thoughts arrive with the reply, so it spans the model call
    } else if (!final && t - this.lastThoughtEmit < THOUGHT_THROTTLE_MS) {
      s.detail = redactSecrets(text.slice(0, THOUGHT_MAX));
      return;
    }
    s.detail = redactSecrets(text.slice(0, THOUGHT_MAX));
    this.lastThoughtEmit = t;
    if (final) { s.status = "done"; s.endedAt = t; this.thinking = undefined; this.thoughtChars += text.length; }
    this.put(s);
  }

  private closeThinking(status: "done" | "unreported" = "done") {
    const s = this.thinking;
    if (!s) return;
    this.thinking = undefined;
    s.status = status; s.endedAt = this.now();
    this.put(s);
  }

  /** Step starts (or is re-seen by the legacy onTool "run" hook): idempotent per id. */
  toolStart(name: string, args: unknown, callId?: string): Step {
    const id = callId ?? `${name}-${++this.seq}`;
    const have = this.steps.get(id);
    if (have) return have;
    this.closeThinking();
    const detail = name.startsWith("composio_") ? undefined : stepDetail(args);
    const s: Step = { turnId: this.id, id, kind: "tool", tool: name, title: name, ...(detail ? { detail } : {}), status: "running", startedAt: this.now() };
    this.put(s);
    return s;
  }

  toolEnd(name: string, args: unknown, info: { ok: boolean; ms: number; error?: string; denied?: boolean; revised?: boolean; feedback?: string; approvedBy?: Step["approvedBy"] }, callId?: string): Step {
    if (name.startsWith("composio_")) {
      this.recentFailure = !info.ok;
      if (!info.ok) this.progress("failed", info.denied ? "You declined this action. I didn't run it." :
        info.error?.includes("may have completed") ? "The app didn't confirm the outcome. Check it before retrying." :
        /Composio rejected this action/i.test(info.error ?? "") ? "Composio rejected the action; no result was confirmed." :
        /timed out/i.test(info.error ?? "") ? "The connected app took too long to respond." :
        /expired|access denied|reconnect/i.test(info.error ?? "") ? "I couldn't verify access. Check your sign-in and connected app permissions." :
        /invalid message|unreadable/i.test(info.error ?? "") ? "The app returned data I couldn't read." :
        "I couldn't complete that connected app step.");
    }
    const s = this.steps.get(callId ?? "") ?? this.toolStart(name, args, callId);
    if (info.approvedBy) s.approvedBy = info.approvedBy;
    s.status = info.denied || info.revised ? "denied" : info.ok ? "done" : "error";
    s.endedAt = this.now();
    // A revision request is shown as a denied step (additive contract: no new status) whose detail says what was asked.
    if (info.revised) s.detail = redactSecrets(`Revision requested: ${(info.feedback ?? "").replace(/\s+/g, " ")}`).slice(0, DETAIL_MAX);
    if (!info.ok && info.error && !info.denied) s.detail = [s.detail, redactSecrets(info.error).replace(/\s+/g, " ").slice(0, DETAIL_MAX)].filter(Boolean).join(" - ").slice(0, DETAIL_MAX * 2);
    this.lastMark = s.endedAt;
    this.put(s);
    return s;
  }

  /** Counters actually observed before a stream failed; never a completed reply or timing sample. */
  recordInterruptedUsage(usage: Usage) {
    if (this.ended) return;
    for (const field of ["inputTokens", "outputTokens", "thoughtTokens", "cachedTokens"] as const) {
      const value = usage[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
      const next = (this.interruptedUsage[field] ?? 0) + value;
      if (Number.isSafeInteger(next)) this.interruptedUsage[field] = next;
    }
  }

  /** One model reply finished. */
  usage(u: Usage, ms: number, ttftMs?: number) {
    if (this.ttftMs === undefined && typeof ttftMs === "number") this.ttftMs = Math.max(0, Math.round(ttftMs));
    if (typeof u.cachedTokens === "number") this.cachedTokens = (this.cachedTokens ?? 0) + u.cachedTokens;
    this.closeThinking();
    this.turns++;
    const timed = Number.isFinite(ms) && ms > 0;
    if (timed) this.modelMs += ms;
    else this.hasUntimedReply = true;
    const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    const observed = (before: number | undefined, value: number | undefined) => {
      const sum = (before ?? 0) + (count(value) ? value : 0);
      return count(value) && Number.isSafeInteger(sum) ? sum : before;
    };
    this.observedInputTokens = observed(this.observedInputTokens, u.inputTokens);
    this.observedThoughtTokens = observed(this.observedThoughtTokens, u.thoughtTokens);
    function estimate(chars: number, tracker: TurnTracker) {
      tracker.hasEstimate = true;
      tracker.outTokens += Math.ceil(chars / 4);
    }
    if (count(u.outputTokens)) {
      this.hasReported = true;
      this.outTokens += u.outputTokens;
    } else if (this.replyChars > 0) estimate(this.replyChars, this);
    else this.hasUnknown = true;
    if (count(u.thoughtTokens)) {
      this.hasReported = true;
      this.outTokens += u.thoughtTokens;
    } else if (this.thoughtChars > 0) estimate(this.thoughtChars, this);
    this.discardReplyEstimate();
    this.lastMark = this.now();
  }

  /** Finish once; a missing step result is not evidence of success or failure. */
  end(outcome: TurnOutcome = "completed") {
    if (this.ended) return;
    if (this.cancelled) outcome = "cancelled";
    this.closeThinking(outcome === "completed" ? "done" : "unreported");
    for (const s of this.steps.values()) {
      if (s.status === "running") { s.status = "unreported"; s.endedAt = this.now(); this.put(s); }
    }
    this.ended = true;
    const endedAt = this.now();
    // Partial text has no matching completed model window and cannot contribute to a rate.
    const hasInterruptedUsage = Object.keys(this.interruptedUsage).length > 0;
    const partialChars = outcome !== "completed" && hasInterruptedUsage ? 0 : this.replyChars + this.thoughtChars;
    const partial = partialChars > 0;
    const estimated = this.hasEstimate || partial;
    const outputTokenSource = this.hasUnknown ? "unknown"
      : this.hasReported ? estimated ? "mixed" : "reported" : estimated ? "estimated" : "unknown";
    const outputTokens = this.outTokens + Math.ceil(partialChars / 4);
    const secs = this.modelMs / 1000;
    const tokensPerSec = outcome === "completed" && outputTokenSource === "reported" && !this.hasUntimedReply && secs > 0
      ? Math.round((outputTokens / secs) * 10) / 10 : 0;
    const totalMs = Math.max(0, endedAt - this.startedAt) + (this.timings.queueMs ?? 0) + (this.timings.initializationMs ?? 0);
    const timings = { ...this.timings, modelMs: this.modelMs, totalMs };
    this.emit("turn.end", { turnId: this.id, ...(this.sessionId ? { sessionId: this.sessionId } : {}), outcome, endedAt, timings, steps: this.steps.size, turns: this.turns, outputTokens, outputTokenSource, tokensPerSec, ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}), ...(this.cachedTokens !== undefined ? { cachedTokens: this.cachedTokens } : {}), ...(hasInterruptedUsage ? { interruptedUsage: { ...this.interruptedUsage } } : {}), ...(this.observedInputTokens !== undefined ? { observedInputTokens: this.observedInputTokens } : {}), ...(this.observedThoughtTokens !== undefined ? { observedThoughtTokens: this.observedThoughtTokens } : {}) });
  }
}

/** Voice: map LiveEvents.onToolStatus to step events (turnId "voice"). */
export class VoiceSteps {
  private n = 0;
  private open = new Map<string, Step[]>();
  constructor(private emit: Emit, private now: () => number = Date.now) {}
  status(name: string, status: "run" | "denied" | "error" | "done") {
    const put = (s: Step) => this.emit("step", { ...s });
    if (status === "run") {
      const s: Step = { turnId: "voice", id: `${name}-${++this.n}`, kind: "tool", tool: name, title: name, status: "running", startedAt: this.now() };
      (this.open.get(name) ?? this.open.set(name, []).get(name)!).push(s);
      put(s);
      return;
    }
    const q = this.open.get(name);
    let s = q?.shift();
    if (!s) s = { turnId: "voice", id: `${name}-${++this.n}`, kind: "tool", tool: name, title: name, status: "running", startedAt: this.now() };
    s.status = status === "done" ? "done" : status;
    s.endedAt = this.now();
    put(s);
  }
}
