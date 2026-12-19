import type { SpeechAudio } from "@coatcard/voice";
import { base64ToBytes, bytesToBase64, bytesToInt16, floatToInt16, int16ToBytes, int16ToFloat, resample } from "../src/audio/pcm.js";

const LABELS: Readonly<Record<string, string>> = {
  create_pdf: "PDF", create_docx: "Word document", create_xlsx: "spreadsheet", create_pptx: "presentation",
  merge_pdf: "PDF merge", edit_file: "file edit", write_file: "file write", read_file: "file read",
  read_document: "document read", bash: "command", bash_bg: "background command",
  composio_search: "connected app lookup", composio_tool_schema: "action requirements", composio_execute: "connected app",
  web_search: "web search", web_fetch: "page read", ask_user: "clarification", spawn_agent: "subtask",
};
const QUIET = new Set(["todo_read", "todo_write"]);
const MIN_GAP_MS = 4_000;
const HEARTBEAT_MS = 15_000;
const SYNTH_TIMEOUT_MS = 7_500;
const MAX_NOTICE_SECONDS = 12;

function pcmForLive(audio: SpeechAudio): string {
  const rate = audio?.sampleRate;
  if (!Number.isInteger(rate) || rate < 8_000 || rate > 48_000 ||
      typeof audio.pcmBase64 !== "string" || audio.pcmBase64.length > Math.ceil(rate * 2 * MAX_NOTICE_SECONDS / 3) * 4) {
    throw new Error("Invalid voice progress audio");
  }
  const bytes = base64ToBytes(audio.pcmBase64);
  if (!bytes.length || bytes.length % 2 || bytes.length > rate * 2 * MAX_NOTICE_SECONDS) throw new Error("Invalid voice progress audio");
  return rate === 24_000 ? audio.pcmBase64 :
    bytesToBase64(int16ToBytes(floatToInt16(resample(int16ToFloat(bytesToInt16(bytes)), rate, 24_000))));
}

/** A deterministic view of the owned desktop turn. Only fixed labels and observed states are spoken. */
export class VoiceTaskProgress {
  private abort = new AbortController();
  private speechAbort = new AbortController();
  private latest = "I’m starting your task.";
  private lastSpoken = "";
  private lastIssueAt = -Infinity;
  private pending?: string;
  private active = false;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly seen = new Map<string, string>();
  private done = 0;
  private checklist?: { done: number; total: number };
  private waiting = false;
  private speechDisabled = false;

  constructor(private opts: {
    signal: AbortSignal;
    isCurrent(): boolean;
    synthesize?: (text: string, signal: AbortSignal) => Promise<SpeechAudio>;
    publishAudio(pcmBase64: string): void;
    now?: () => number;
  }) {
    if (opts.signal.aborted) this.abort.abort();
    else opts.signal.addEventListener("abort", this.stop, { once: true });
  }

  start() {
    this.say(this.latest);
    if (!this.current()) return;
    this.heartbeat = setInterval(() => {
      if (this.current() && !this.active && !this.pending && this.now() - this.lastIssueAt >= HEARTBEAT_MS) {
        // Repeat only the actual waiting/running state, not an old completion.
        this.say(this.waiting ? "I’m still waiting for your input in chat." : this.checklist
          ? "I’m still working. " + this.checklist.done + " of " + this.checklist.total + " checklist steps are complete."
          : this.done
          ? `I’m still working. ${this.done} ${this.done === 1 ? "step has" : "steps have"} finished so far.`
          : "The task is still running. No step has finished yet.");
      }
    }, HEARTBEAT_MS);
  }

  get summary() { return this.latest; }

  running(tool: string) {
    if (!this.current() || QUIET.has(tool)) return;
    this.waiting = false;
    const label = Object.hasOwn(LABELS, tool) ? LABELS[tool] : "tool";
    this.update("I’m running the " + label + " step.");
  }

  observe(event: string, data: unknown) {
    if (!this.current() || !data || typeof data !== "object") return;
    const d = data as { phase?: string; kind?: string; tool?: string; id?: string; status?: string; todos?: { status: string }[] };
    if (event === "todos" && Array.isArray(d.todos) && d.todos.length > 1) {
      const done = d.todos.filter(item => item.status === "completed").length;
      const previous = this.checklist;
      this.checklist = { done, total: d.todos.length };
      if (done && done < d.todos.length && done > (previous?.done ?? 0)) {
        this.update(done + " of " + d.todos.length + " checklist steps are complete.");
      }
      return;
    }
    if (event === "turn.progress") {
      if (d.phase === "authorization" || d.phase === "waiting-input") {
        this.waiting = true;
        this.update("I need your input before I continue. Check the card in chat.");
      } else if (d.phase === "checking") {
        this.waiting = false;
        this.update("I’m checking the connection.");
      } else if (d.phase === "continuing-checklist") {
        this.waiting = false;
        this.update("I’m moving on to the next checklist step.");
      } else if (d.phase === "resumed") {
        this.waiting = false;
        this.update("I received your response. I’m checking what can continue.");
      }
      return;
    }
    if (event !== "step" || d.kind !== "tool" || !d.tool || !d.id || !d.status ||
        QUIET.has(d.tool) || this.seen.get(d.id) === d.status) return;
    if (!["running", "done", "error", "denied"].includes(d.status)) return;
    this.seen.set(d.id, d.status);
    if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value!);
    this.waiting = false;
    const label = Object.hasOwn(LABELS, d.tool) ? LABELS[d.tool] : "tool";
    if (d.status === "running") this.update(`I’m preparing the next ${label} step.`);
    if (d.status === "done") {
      this.done++;
      this.update(this.checklist ? `The ${label} action finished.` :
        `The ${label} step finished. ${this.done} ${this.done === 1 ? "step is" : "steps are"} complete so far.`);
    }
    if (d.status === "error") this.update(`The ${label} step didn’t finish. Details are in chat.`);
    if (d.status === "denied") this.update(`The ${label} step did not run. Check the decision in chat.`);
  }

  private update(text: string) {
    this.latest = text;
    this.say(text);
  }
  private now() { return this.opts.now?.() ?? Date.now(); }
  private current() { return !this.abort.signal.aborted && this.opts.isCurrent(); }

  private say(text: string) {
    if (!this.current() || this.speechDisabled || !this.opts.synthesize || this.lastSpoken === text) return;
    // Keep the latest status when several steps resolve together. Chat still
    // records every individual step, including those grouped for voice.
    this.pending = text;
    this.pump();
  }

  private pump() {
    if (!this.current() || this.speechDisabled || this.active || this.timer || !this.pending || !this.opts.synthesize) return;
    const wait = this.lastIssueAt + MIN_GAP_MS - this.now();
    if (wait > 0) {
      this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, wait);
      return;
    }
    const text = this.pending;
    this.pending = undefined;
    this.lastIssueAt = this.now();
    this.lastSpoken = text;
    this.active = true;
    const signal = AbortSignal.any([this.abort.signal, this.speechAbort.signal, AbortSignal.timeout(SYNTH_TIMEOUT_MS)]);
    const synthesize = this.opts.synthesize;
    void Promise.resolve().then(async () => {
      if (!this.current() || signal.aborted) return;
      const audio = await synthesize(text, signal);
      if (this.current() && !signal.aborted) this.opts.publishAudio(pcmForLive(audio));
    }).catch(() => {
      if (this.current()) this.speechDisabled = true; // optional narration never retries on a failed connection
    }).finally(() => { this.active = false; this.pump(); });
  }

  stop = () => {
    this.opts.signal.removeEventListener("abort", this.stop);
    this.abort.abort();
    this.silence();
  };

  silence() {
    this.speechDisabled = true;
    this.speechAbort.abort();
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    this.timer = undefined;
    this.heartbeat = undefined;
    this.pending = undefined;
  }
}

// Explicit task/revision phrases only. Status questions are handled before
// this rule, and quoted text never becomes a standalone continuation.
export function voiceTaskIntent(text: string): boolean {
  return /^(?:(?:can|could|would) you (?:just )?|i (?:just )?(?:want|wanted) (?:you )?to |please )?(?:make|create|write|draft|build|compile|prepare|generate|check|review|fix|read|summarize|find|organize|update|expand|list|show me)\s+\S/i.test(text);
}

// Authorization comes from the owned transcript, not a model paraphrase.
export function voiceConnectorScope(text: string): string | undefined {
  if (text.length > 4000 || /[\r\n"<>]/.test(text)) return;
  const words = text.match(/\b(?:gmail|outlook|notion|github)\b/gi);
  const apps = new Set(words?.map(word => word.toLowerCase()));
  if (apps.size !== 1 || /\b(?:do not|don['’]t|never|instead of|not using)\b/i.test(text)) return;
  if (!voiceTaskIntent(text) && !/\b(?:how many|are there|do i have)\b.*\b(?:emails?|messages?|repositories|repos|pages)\b/i.test(text)) return;
  const app = apps.values().next().value!;
  const escapedObjective = {
    gmail: /\b(?:emails?|mails?|inbox|messages?|unread)\b/i,
    outlook: /\b(?:emails?|mails?|inbox|messages?|unread)\b/i,
    notion: /\b(?:pages?|notes?|databases?)\b/i,
    github: /\b(?:repos?|repositories|issues?|pull requests?|commits?)\b/i,
  }[app]!;
  const directApp = new RegExp("^(?:please )?(?:check|open) (?:my )?" + app + "[.!?]*$", "i");
  const contentAction = /\b(?:check|read|list|show|fetch|get|search|find|count|summarize|how many)\b/i;
  return directApp.test(text.trim()) || (contentAction.test(text) && escapedObjective.test(text)) ? app : undefined;
}

export function validateVoiceConnector(connector: string | undefined, name: string, input: unknown): string | undefined {
  if (!["composio_search", "composio_tool_schema", "composio_execute"].includes(name)) return;
  if (!connector) return "Ask the user to explicitly name the connected app before using it in voice.";
  if (name === "composio_search") {
    const query = (input as { query?: unknown } | null)?.query;
    const names = typeof query === "string" ? query.replaceAll("_", " ").match(/\b(?:gmail|outlook|notion|github)\b/gi) : null;
    if (!names?.some(app => app.toLowerCase() !== connector)) return;
    return "Search only the connected app named in the current request.";
  }
  const action = (input as { tool?: unknown } | null)?.tool;
  if (typeof action !== "string" || !action.startsWith(connector.toUpperCase() + "_")) {
    return "This voice request is limited to " + connector + ". Do not try a different app.";
  }
}

export function voiceChecklistShouldPause(text: string): boolean {
  return /\b(?:wait for (?:me|my (?:approval|confirmation|go.ahead))|(?:pause|stop) after|(?:ask|check) (?:me|with me) before|(?:only|just) (?:do |complete )?(?:the )?(?:first|next|step (?:one|\d+))|(?:first|next) step only)\b/i.test(text);
}

export function voiceChecklistIntent(text: string): "plan" | "start" | "resume" | undefined {
  const q = text.trim().replace(/[.!?]+$/, "");
  if (q.length > 4000 || /[\r\n"<>]/.test(q)) return;
  if (/^(?:please )?(?:make|create|draft|outline|give me|show me|prepare)\b.{0,55}\b(?:plan|checklist)\b/i.test(q) &&
      !/\b(?:and|then) (?:start|implement|execute|apply|carry out)\b/i.test(q)) return "plan";
  if (/^(?:good[, ]+|okay[, ]+|ok[, ]+)?(?:please )?(?:go ahead|move (?:on )?to (?:the )?next(?: step)?|take the next step|next step)$/i.test(q)) return "resume";
  if (/^(?:please )?(?:add|put|turn) (?:that|this|the plan)\b.{0,120}\b(?:task|checklist)\b.{0,60}\b(?:start|execute|work through|go through)\b/i.test(q) ||
      /^(?:please )?(?:start|execute|implement|carry out|work through|complete) (?:the |this |that |all (?:the )?)?(?:plan|checklist|steps)\b/i.test(q)) return "start";
}

export function voiceTaskFollowUp(text: string): boolean {
  const plain = text.trim().replace(/[.!?]+$/, "");
  return plain.length <= 180 && !/[\r\n"<>]/.test(plain) && /^(?:(?:please )?(?:keep going|continue(?: the task| from the last (?:successful )?step)?|carry on|resume(?: the task)?|make it better|make it shorter|expand it|add (?:(?:more )?(?:exercises|examples|details|explanations)(?: with (?:answers|hints))?)))$/i.test(plain);
}
