import { redactSecrets, type Answer, type Question } from "@coatcard/core";

const clip = (t: string, max: number) => (t.length > max ? t.slice(0, max - 3) + "..." : t);
const oneLine = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v) ?? "").replace(/\s+/g, " ");
/** Args whose full value the user must see before approving (never truncated). */
const FULL = new Set(["command", "cmd", "script"]);
/** Bulk-content args summarised by size so the prompt stays readable. */
const BULK = new Set(["content", "text", "body", "new_string", "old_string", "data", "html", "signature"]);

/** Text of a permission prompt: full shell command, explicit overwrite flag for write_file, clipped everything else. */
export function formatPermission(tool: { name: string; risk: string }, args: unknown, sticky: boolean, opts: { revise?: boolean; themes?: boolean; prefix?: string } = {}): string {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(a)) {
    if (FULL.has(k) && typeof v === "string") lines.push(`    ${k}:`, ...v.split(/\r?\n/).map((l) => `      ${l}`));
    else if (BULK.has(k) && typeof v === "string") lines.push(`    ${k}: <${v.length} chars> ${clip(oneLine(v), 80)}`);
    else lines.push(`    ${k}: ${clip(oneLine(v), 200)}`);
  }
  if (tool.name === "write_file" && !("overwrite" in a)) lines.push("    overwrite: false");
  const note = sticky ? "" : " (asks every time)";
  const always = opts.prefix ? `(p)refix "${opts.prefix}" always` : `(a)lways${note}`;
  return redactSecrets(`\n? Allow ${tool.name} [${tool.risk}]?\n${lines.join("\n")}\n  (y)es / ${always}${opts.revise ? " / (r)evise" : ""}${opts.themes ? " / (t)heme" : ""} / (n)o: `);
}

export type PermissionInput = "allow" | "allow-always" | "allow-prefix" | "deny" | "revise" | "theme";

/** Pure parsing of the approval answer. `r` / `t` only count when offered (otherwise they are a denial, like any unknown input). */
export function parsePermissionInput(input: string, opts: { revise?: boolean; themes?: boolean; prefix?: boolean } = {}): PermissionInput {
  const t = input.trim().toLowerCase();
  if (opts.prefix && (t === "p" || t === "prefix")) return "allow-prefix";
  if (opts.prefix && t.startsWith("a")) return "deny"; // "always" is not offered for shell commands
  if (opts.revise && (t === "r" || t === "revise")) return "revise";
  if (opts.themes && (t === "t" || t === "theme")) return "theme";
  return t.startsWith("a") ? "allow-always" : t === "y" || t === "yes" ? "allow" : "deny";
}

export const REVISE_PROMPT = "\n  What should change? (e.g. use the emerald theme, make it shorter)\n  change> ";

export const THEME_CYCLE = ["indigo", "emerald", "slate", "sunset"] as const;
/** Next theme in the cycle; `current` is the effective theme (unknown/undefined starts from the format's default). */
export function nextTheme(current: string | undefined, format?: string): string {
  const cur = current ?? (format === "custom" ? "indigo" : "slate");
  const i = (THEME_CYCLE as readonly string[]).indexOf(cur.toLowerCase());
  return THEME_CYCLE[(i + 1) % THEME_CYCLE.length];
}

/** Heuristic scope of a free-text change request: pure styling words => design, otherwise both. */
export function guessScope(text: string): "design" | "both" {
  const design = /\b(themes?|colou?rs?|accent|styles?|design|layout|font|dark|light|emerald|indigo|slate|sunset)\b/i.test(text);
  const content = /\b(shorter|longer|tone|casual|formal|rewrite|add|remove|mention|subject|wording|text|content|polite|friendly|translate)\b/i.test(text);
  return design && !content ? "design" : "both";
}

/**
 * Line queue over a readline-like emitter. Unlike rl.question it never drops lines that arrive while the agent is
 * busy (piped input), and every pending read resolves with null when input ends, so nothing can hang on a closed stdin.
 */
export class LineReader {
  private lines: string[] = [];
  private waiters: ((l: string | null) => void)[] = [];
  closed = false;
  constructor(private rl: { on(ev: string, cb: (...a: any[]) => void): unknown; setPrompt(p: string): void; prompt(): void }) {
    rl.on("line", (l: string) => { const w = this.waiters.shift(); if (w) w(l); else this.lines.push(l); });
    rl.on("close", () => { this.closed = true; for (const w of this.waiters.splice(0)) w(null); });
  }
  /** Drop typed-ahead input (interactive only: it must not answer a permission prompt). */
  discard() { this.lines.length = 0; }
  read(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((res) => {
      const done = (l: string | null) => { signal?.removeEventListener("abort", onAbort); res(l); };
      const onAbort = () => { const i = this.waiters.indexOf(done); if (i >= 0) this.waiters.splice(i, 1); done(null); };
      this.waiters.push(done);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    });
  }
}

// ---- ask_user (model asks the human) ----

const ESC = String.fromCharCode(27);
const dimText = (t: string) => `${ESC}[2m${t}${ESC}[0m`;

/** Prompt line shown while waiting for the answer. */
export const QUESTION_PROMPT = "  answer> ";

/** Text shown for a question: dim header, the question, numbered options with descriptions, and how to answer. */
export function formatQuestion(q: Question): string {
  const opts = q.options ?? [];
  const lines: string[] = [""];
  if (q.header) lines.push(dimText(`  ${q.header}`));
  lines.push(`? ${q.question}`);
  opts.forEach((o, i) => lines.push(`  ${i + 1}. ${o.label}${o.description ? dimText(` - ${o.description}`) : ""}`));
  const how: string[] = [];
  if (opts.length) how.push(q.multiSelect ? "Type a number (or several, comma-separated)" : "Type a number");
  if (q.allowFreeText ?? opts.length === 0) how.push(opts.length ? "or type your own answer" : q.placeholder ? `Type your answer (${q.placeholder})` : "Type your answer");
  how.push(q.defaultValue ? `Enter = ${q.defaultValue}` : "Enter or s = skip");
  lines.push(dimText(`  ${how.join(", ").replace(/, or type/, " or type")}${q.defaultValue ? "; s = skip" : ""}`));
  return redactSecrets(lines.join("\n"));
}

export type ParsedAnswer = { kind: "answer"; answer: Answer } | { kind: "skip" } | { kind: "invalid"; message: string };

/** Pure parsing of one typed line: numbers pick options (several for multi-select), other text is a free-text answer when allowed. */
export function parseAnswer(q: Question, input: string): ParsedAnswer {
  const opts = q.options ?? [];
  const freeText = q.allowFreeText ?? opts.length === 0;
  const t = input.trim();
  if (/^(s|skip)$/i.test(t)) return { kind: "skip" };
  if (!t) {
    if (!q.defaultValue) return { kind: "skip" };
    const d = opts.find((o) => (o.value ?? o.label) === q.defaultValue || o.label === q.defaultValue);
    if (d) return { kind: "answer", answer: { selected: [d.value ?? d.label] } };
    return freeText ? { kind: "answer", answer: { text: q.defaultValue } } : { kind: "skip" };
  }
  if (opts.length) {
    const tokens = t.split(/[\s,]+/).filter(Boolean);
    if (tokens.length && tokens.every((x) => /^\d+$/.test(x))) {
      const idx = [...new Set(tokens.map(Number))];
      const bad = idx.find((n) => n < 1 || n > opts.length);
      if (bad !== undefined) return { kind: "invalid", message: `${bad} is not an option (choose 1-${opts.length}).` };
      if (idx.length > 1 && !q.multiSelect) return { kind: "invalid", message: "Choose only one option." };
      return { kind: "answer", answer: { selected: idx.map((n) => opts[n - 1].value ?? opts[n - 1].label) } };
    }
    const exact = opts.find((o) => o.label.toLowerCase() === t.toLowerCase());
    if (exact) return { kind: "answer", answer: { selected: [exact.value ?? exact.label] } };
    if (!freeText) return { kind: "invalid", message: `Type a number from 1 to ${opts.length}, or s to skip.` };
  }
  if (!freeText) return { kind: "invalid", message: "Type a number, or s to skip." };
  return { kind: "answer", answer: { text: t.slice(0, 4000) } };
}

// ---- permission modes / plan mode ----

import { PERMISSION_MODES, nextMode, type PermissionMode } from "@coatcard/core";

/** /mode argument: a mode name (unique prefixes allowed: "auto", "all", "pl", "man"); undefined = invalid; "" = cycle. */
export function parseModeArg(arg: string | undefined): PermissionMode | "cycle" | undefined {
  const t = (arg ?? "").trim().toLowerCase();
  if (!t) return "cycle";
  const exact = PERMISSION_MODES.find((m) => m === t);
  if (exact) return exact;
  const hits = PERMISSION_MODES.filter((m) => m.startsWith(t) || m.replace("-", "").startsWith(t));
  return hits.length === 1 ? hits[0] : undefined;
}

/** Shift+Tab cycle: allow-all is skipped (it needs the typed confirmation of /mode allow-all). */
export function cycleModeSafe(m: PermissionMode): PermissionMode {
  let n = nextMode(m);
  if (n === "allow-all") n = nextMode(n);
  return n;
}

/** Prompt text with the current mode, e.g. "[auto-edit] > ". */
export const modePrompt = (mode: PermissionMode, lead = "\n") => `${lead}${dimText(`[${mode}]`)} > `;

export const ALLOW_ALL_CONFIRM_PROMPT = "  type YES to auto-approve all tool calls this session, including external and destructive actions: ";
export const isAllowAllConfirmed = (input: string | null) => input !== null && input.trim() === "YES";

export type PlanChoice = { kind: "decision"; decision: "approve-auto-edit" | "approve-manual" | "reject" } | { kind: "revise" } | { kind: "invalid" };
export const PLAN_PROMPT = "  choice> ";

/** The plan and the numbered choices. */
export function formatPlanReview(plan: string): string {
  return redactSecrets(["", dimText("  Proposed plan"), "", plan.trim(), "", "? Approve this plan?",
    "  1. Yes, and auto-approve file edits (auto-edit mode)",
    "  2. Yes, but ask before each change (manual mode)",
    "  3. No, revise the plan (you will be asked what to change)",
    "  4. Reject (stay in plan mode)"].join("\n"));
}

export function parsePlanChoice(input: string): PlanChoice {
  const t = input.trim().toLowerCase();
  if (t === "1") return { kind: "decision", decision: "approve-auto-edit" };
  if (t === "2") return { kind: "decision", decision: "approve-manual" };
  if (t === "3" || t === "r" || t === "revise") return { kind: "revise" };
  if (t === "4" || t === "n" || t === "no" || t === "reject") return { kind: "decision", decision: "reject" };
  return { kind: "invalid" };
}
