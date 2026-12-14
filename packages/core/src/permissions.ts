import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { Risk, Tool, ToolContext, ToolPreview } from "./types.js";
import { PLAN_BLOCKED_MESSAGE, type ModeController } from "./modes.js";
import { commandPrefix, isInsideWorkspace, matchesPrefix, realOfExisting, validPrefix, type RuleStore } from "./rules.js";

/** allow-prefix: (shell tools only) approve this call and remember its command prefix (first 1-2 words) for this workspace. */
export type Decision = "allow" | "allow-always" | "allow-prefix" | "deny" | "revise";
/** How a call was approved: a permission mode, a stored rule, the user's click, or implicit access when absent. */
export type ApprovedBy = "mode:auto-edit" | "mode:allow-all" | "rule" | "user";
export type FeedbackScope = "content" | "design" | "both";
/** The user's change request that accompanies a `revise` decision. */
export interface Feedback { text: string; scope?: FeedbackScope }
/** Richer answer of an Ask: the decision plus optional feedback (revise), an arg patch (allow) and a prefix (allow-prefix). */
export interface DecisionDetail { decision: Decision; feedback?: Feedback; patch?: Record<string, unknown>; /** with allow-prefix: prefix to remember (validated; derived from the command when absent/invalid) */ prefix?: string }
/** Extra facts handed to an Ask: the effective per-call risk and, for shell commands, the prefix "allow-prefix" would remember. */
export interface AskInfo { risk: Risk; prefix?: string }
/** An Ask may resolve a bare decision string (old behaviour) or a DecisionDetail. */
export type Ask = (tool: Tool, args: unknown, preview?: ToolPreview, info?: AskInfo) => Promise<Decision | DecisionDetail>;

/** What permission checking concluded. `allowed: false` + `revise` = the user wants changes instead of a plain denial; `blocked` = plan mode refused without asking. */
export type Outcome =
  | { allowed: true; patch?: Record<string, unknown>; approvedBy?: ApprovedBy }
  | { allowed: false; revise?: { text: string; scope: FeedbackScope }; blocked?: string };

/** Cap on feedback text stored/forwarded to the model. */
export const MAX_FEEDBACK = 2000;

/** The only arg edits a user can make while approving (checked against `Tool.editable` too). accent must be #rrggbb. */
export const patchSchema = z.object({
  format: z.enum(["plain", "professional", "custom"]).optional(),
  theme: z.enum(["indigo", "emerald", "slate", "sunset"]).optional(),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
}).strict();
export type ArgsPatch = z.infer<typeof patchSchema>;

/**
 * Merge a user patch into tool args. Rules: only keys listed in `tool.editable` are accepted (unknown keys rejected);
 * the patch itself is validated by patchSchema; a `theme` patch without `accent` drops any accent the model had set
 * (otherwise the old accent would silently override the chosen theme); the merged args must still parse with the tool's schema.
 */
export function applyPatch(tool: Pick<Tool, "schema" | "editable">, args: unknown, patch: unknown): { ok: true; args: any; patch: ArgsPatch } | { ok: false; error: string } {
  if (!tool.editable?.length) return { ok: false, error: "This tool does not support edits." };
  const pr = patchSchema.safeParse(patch);
  if (!pr.success) return { ok: false, error: `Invalid patch: ${pr.error.issues.map((i) => `${i.path.join(".") || "patch"}: ${i.message}`).join("; ")}` };
  const bad = Object.keys(pr.data).filter((k) => !tool.editable!.includes(k));
  if (bad.length) return { ok: false, error: `Not editable: ${bad.join(", ")}` };
  const merged: Record<string, unknown> = { ...((args && typeof args === "object" ? args : {}) as Record<string, unknown>) };
  if (pr.data.theme !== undefined && pr.data.accent === undefined) delete merged.accent;
  for (const [k, v] of Object.entries(pr.data)) if (v !== undefined) merged[k] = v;
  const parsed = tool.schema.safeParse(merged);
  if (!parsed.success) return { ok: false, error: `Edited arguments are invalid: ${parsed.error.issues.map((i) => i.message).join("; ").slice(0, 300)}` };
  return { ok: true, args: parsed.data, patch: pr.data };
}

/** Tools that run arbitrary commands: approving one call must never approve the next. */
const EXEC_LIKE = /^(bash|sh|shell|powershell|pwsh|cmd|exec|execute|run_command|run_shell|terminal)$/i;

/** Whether "always allow" may be offered/honoured for this tool (never for exec-style tools or external/destructive risk). */
export function canAlwaysAllow(tool: Pick<Tool, "name" | "risk">): boolean {
  return tool.risk !== "destructive" && tool.risk !== "external" && !EXEC_LIKE.test(tool.name);
}

export const isExecLike = (name: string) => EXEC_LIKE.test(name);

/** File-edit tools that auto-approve in auto-edit mode (when everything they touch is inside the workspace). */
export const AUTO_EDIT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "create_docx", "create_pdf", "create_pptx", "create_xlsx", "merge_pdf", "reindex", "rag_scope"]);

/** Paths a call will modify: `Tool.touches`, else the well-known path argument of the built-in file tools. Never throws. */
export function touchedPaths(tool: Pick<Tool, "name" | "touches">, args: unknown, ctx: ToolContext): string[] {
  try {
    if (tool.touches) return tool.touches(args as any, ctx).filter((p) => typeof p === "string" && p);
  } catch { return []; }
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const names: string[] = [];
  if (tool.name === "write_file" || tool.name === "edit_file" || /^create_/.test(tool.name)) names.push("path");
  else if (tool.name === "merge_pdf") names.push("out");
  return names.map((k) => a[k]).filter((v): v is string => typeof v === "string" && !!v);
}

const SEVERITY: Record<Risk, number> = { read: 0, write: 1, external: 2, destructive: 3 };

export interface PermissionsOptions {
  /** Current permission mode (shared with the host/Agent). Absent = always "manual". */
  modes?: ModeController;
  /** Persisted per-workspace rules (prefix rules for shell commands, per-tool "always"). */
  rules?: RuleStore;
  /** Workspace root used for the "inside the workspace" check and riskFor contexts. */
  cwd?: string;
  /** Whether this workspace was explicitly trusted by the user (default: false). */
  trustedWorkspace?: boolean;
}

type Eval = { action: "auto"; by?: ApprovedBy } | { action: "block"; message: string } | { action: "ask" };

const SENSITIVE_TAINTED_FILENAMES = new Set([
  "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".npmrc",
  "coatcard.md", "agent.md", "agents.md", "claude.md",
]);

function isSensitiveTaintedPath(root: string, p: string): boolean {
  const rootAbs = resolve(root);
  const abs = isAbsolute(p) ? resolve(p) : resolve(rootAbs, p);
  const checkRel = (r: string, a: string): boolean => {
    const rel = relative(r, a).split(sep).join("/").toLowerCase();
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return true;
    const parts = rel.split("/").filter(Boolean);
    const base = parts[parts.length - 1] ?? "";
    if (SENSITIVE_TAINTED_FILENAMES.has(base)) return true;
    if (/(^|\/)\.git\/hooks(\/|$)/.test(rel)) return true;
    if (/(^|\/)\.husky(\/|$)/.test(rel)) return true;
    if (/(^|\/)\.github\/workflows(\/|$)/.test(rel)) return true;
    if (/(^|\/)\.(coatcard|claude|vscode)(\/|$)/.test(rel)) return true;
    if (/(^|\/)skills(\/|$)/.test(rel)) return true;
    return false;
  };
  if (checkRel(rootAbs, abs)) return true;
  if (checkRel(realOfExisting(rootAbs), realOfExisting(abs))) return true;
  return false;
}

/**
 * Allow-all approves every tool call. Plan mode permits reads only. Other modes apply `autoRisks`,
 * ask for external/destructive calls, then check workspace auto-edits and stored rules.
 */
export class Permissions {
  private always = new Set<string>();
  private prefixes = new Set<string>();
  private _tainted = false;
  private _taintReasons: string[] = [];
  private _trustedWorkspace: boolean;
  private taintListeners = new Set<(tainted: boolean, reasons: string[]) => void>();
  readonly modes?: ModeController;
  readonly rules?: RuleStore;
  readonly cwd?: string;
  constructor(private ask: Ask, private autoRisks: Risk[] = ["read"], opts: PermissionsOptions = {}) {
    this.modes = opts.modes;
    this.rules = opts.rules;
    this.cwd = opts.cwd;
    this._trustedWorkspace = !!opts.trustedWorkspace;
  }

  private emitTaint(): void {
    const reasons = [...this._taintReasons];
    for (const l of [...this.taintListeners]) {
      try { l(this._tainted, reasons); } catch { /* listener must not break permissions */ }
    }
  }

  /** Whether this workspace is explicitly trusted (default: false). */
  get trustedWorkspace(): boolean { return this._trustedWorkspace; }
  setTrustedWorkspace(trusted: boolean): void { this._trustedWorkspace = !!trusted; }

  /** Whether this session has been tainted by untrusted content. */
  get tainted(): boolean { return this._tainted; }
  isTainted(): boolean { return this._tainted; }
  getTaintReasons(): string[] { return [...this._taintReasons]; }
  subscribeTaint(fn: (tainted: boolean, reasons: string[]) => void): () => void {
    this.taintListeners.add(fn);
    return () => { this.taintListeners.delete(fn); };
  }
  markTainted(reason?: string): void {
    const wasTainted = this._tainted;
    this._tainted = true;
    const r = typeof reason === "string" ? reason.trim() : "";
    const added = !!r && !this._taintReasons.includes(r);
    if (added) this._taintReasons.push(r);
    if (!wasTainted || added) this.emitTaint();
  }
  restoreTainted(v: boolean, reasons?: string[]): void {
    const next = !!v;
    const dedup: string[] = [];
    if (next && Array.isArray(reasons)) {
      for (const x of reasons) {
        if (typeof x === "string") {
          const t = x.trim();
          if (t && !dedup.includes(t)) dedup.push(t);
        }
      }
    }
    const changed = this._tainted !== next || dedup.join("\0") !== this._taintReasons.join("\0");
    this._tainted = next;
    this._taintReasons = dedup;
    if (changed) this.emitTaint();
  }

  /** A sibling sharing this one's ask/rules/cwd/autoRisks but reading its mode from `modes` (sub-agents: CappedModeController). `wrapAsk` may label the requesting agent. */
  withModes(modes: ModeController, wrapAsk?: (ask: Ask) => Ask): Permissions {
    const child = new Permissions(wrapAsk ? wrapAsk(this.ask) : this.ask, [...this.autoRisks], {
      modes,
      rules: this.rules,
      cwd: this.cwd,
      trustedWorkspace: this._trustedWorkspace,
    });
    if (this._tainted) child.restoreTainted(true, this._taintReasons);
    return child;
  }

  /** Current mode ("manual" without a controller). */
  mode() { return this.modes?.get() ?? "manual"; }

  private ctxFor(ctx?: ToolContext): ToolContext { return ctx ?? { cwd: this.cwd ?? process.cwd() }; }

  /**
   * Effective risk of one call: the tool's declared risk, adjusted by `Tool.riskFor`. A shell tool classified "read" counts
   * as read in plan/auto-edit/allow-all, but in manual mode a lowered risk is ignored (commands keep asking); raising
   * (e.g. destructive) always applies; external tools stay external.
   */
  riskOf(tool: Tool, args?: unknown, ctx?: ToolContext): Risk {
    let r: Risk | undefined;
    try { r = tool.riskFor?.(args, this.ctxFor(ctx)); } catch { r = undefined; }
    if (!r || !(r in SEVERITY)) return tool.risk;
    if (tool.risk === "external" || tool.risk === "destructive") return tool.risk;
    if (SEVERITY[r] < SEVERITY[tool.risk] && this.mode() === "manual") return tool.risk;
    return r;
  }

  private commandOf(tool: Tool, args: unknown): string | undefined {
    const c = isExecLike(tool.name) && args && typeof args === "object" ? (args as any).command : undefined;
    return typeof c === "string" && c.trim() ? c : undefined;
  }

  private insideWorkspace(tool: Tool, args: unknown, ctx?: ToolContext): boolean {
    const paths = touchedPaths(tool, args, this.ctxFor(ctx));
    if (!paths.length) return !AUTO_EDIT_TOOLS.has(tool.name) || tool.name === "reindex" || tool.name === "rag_scope";
    const root = this.cwd ?? ctx?.cwd;
    return !!root && paths.every((p) => isInsideWorkspace(root, p));
  }

  private requiresTaintApproval(tool: Tool, args?: unknown, ctx?: ToolContext): boolean {
    if (isExecLike(tool.name) || tool.name === "bash_bg") return true;
    if (tool.name === "web_search" || tool.name === "web_fetch" || tool.risk === "external" || this.riskOf(tool, args, ctx) === "external") return true;
    if (tool.name.startsWith("mcp__") || tool.name.startsWith("composio_")) return true;
    if (!this.insideWorkspace(tool, args, ctx)) return true;
    const c = this.ctxFor(ctx);
    const paths = touchedPaths(tool, args, c);
    if (paths.length) {
      const root = this.cwd ?? c.cwd;
      if (!root || paths.some((p) => isSensitiveTaintedPath(root, p))) return true;
    }
    return false;
  }

  private evaluate(tool: Tool, args?: unknown, ctx?: ToolContext): Eval {
    const mode = this.mode();
    let review = false;
    try { review = typeof tool.alwaysReview === "function" ? tool.alwaysReview(args as any, this.ctxFor(ctx)) : !!tool.alwaysReview; }
    catch { review = true; }
    if (review) return mode === "plan" ? { action: "block", message: PLAN_BLOCKED_MESSAGE } : { action: "ask" };
    if (this._tainted && this.requiresTaintApproval(tool, args, ctx)) {
      return mode === "plan" ? { action: "block", message: PLAN_BLOCKED_MESSAGE } : { action: "ask" };
    }
    if (mode === "allow-all") return { action: "auto", by: "mode:allow-all" };
    const risk = this.riskOf(tool, args, ctx);
    if (mode === "plan") return risk === "read" ? { action: "auto" } : { action: "block", message: PLAN_BLOCKED_MESSAGE };
    if (mode === "auto-edit" && tool.autoApproveInAutoEdit) return { action: "auto", by: "mode:auto-edit" };
    // A command classified as read-only runs freely in auto-edit. Manual ignores a lowered risk.
    if (risk === "read" && tool.risk !== "read") return { action: "auto", by: "mode:auto-edit" };
    if (this.autoRisks.includes(risk)) return { action: "auto" };
    if (risk === "external" || risk === "destructive") return { action: "ask" };
    if (mode === "auto-edit" && AUTO_EDIT_TOOLS.has(tool.name) && this.insideWorkspace(tool, args, ctx)) return { action: "auto", by: "mode:auto-edit" };
    const cmd = this.commandOf(tool, args);
    if (cmd) {
      if (this.rules?.matchesCommand(tool.name, cmd)) return { action: "auto", by: "rule" };
      for (const k of this.prefixes) { const [t, p] = k.split("\0"); if (t === tool.name && matchesPrefix(cmd, p)) return { action: "auto", by: "rule" }; }
    }
    if (canAlwaysAllow(tool) && (this.always.has(tool.name) || this.rules?.hasAlways(tool.name))) return { action: "auto", by: "rule" };
    return { action: "ask" };
  }

  /** True when check() would prompt (lets callers skip building a preview for auto-approved calls). Pass args/ctx for per-call risk. */
  needsApproval(tool: Tool, args?: unknown, ctx?: ToolContext): boolean {
    return this.evaluate(tool, args, ctx).action === "ask";
  }

  /** The command prefix "allow-prefix" would remember for this call, when it can be offered (shell tool, not external/destructive). */
  offerPrefix(tool: Tool, args: unknown, ctx?: ToolContext): string | undefined {
    const cmd = this.commandOf(tool, args);
    if (!cmd) return undefined;
    const risk = this.riskOf(tool, args, ctx);
    if (risk === "external" || risk === "destructive") return undefined;
    return commandPrefix(cmd);
  }

  /** Full outcome: allow (optionally with an arg patch) / deny / revise (with feedback) / blocked (plan mode). */
  async decide(tool: Tool, args: unknown, preview?: ToolPreview, ctx?: ToolContext): Promise<Outcome> {
    const ev = this.evaluate(tool, args, ctx);
    if (ev.action === "auto") return { allowed: true, ...(ev.by ? { approvedBy: ev.by } : {}) };
    if (ev.action === "block") return { allowed: false, blocked: ev.message };
    const risk = this.riskOf(tool, args, ctx);
    const offered = this.offerPrefix(tool, args, ctx);
    const r = await this.ask(tool, args, preview, { risk, ...(offered ? { prefix: offered } : {}) });
    const d: DecisionDetail = typeof r === "string" ? { decision: r } : r && typeof r === "object" ? r : { decision: "deny" };
    const sticky = risk !== "destructive" && risk !== "external";
    if (d.decision === "allow-always" && sticky && canAlwaysAllow(tool)) {
      this.always.add(tool.name);
      this.rules?.addAlways(tool.name);
    }
    if (d.decision === "allow-prefix" && sticky) {
      const cmd = this.commandOf(tool, args);
      const prefix = cmd && typeof d.prefix === "string" && validPrefix(d.prefix) && matchesPrefix(cmd, d.prefix) ? d.prefix : offered;
      if (cmd && prefix && matchesPrefix(cmd, prefix)) {
        this.prefixes.add(`${tool.name}\0${prefix}`);
        this.rules?.addPrefix(tool.name, prefix);
      }
    }
    if (d.decision === "allow" || d.decision === "allow-always" || d.decision === "allow-prefix") {
      return { allowed: true, approvedBy: "user", ...(d.patch && Object.keys(d.patch).length ? { patch: d.patch } : {}) };
    }
    const text = typeof d.feedback?.text === "string" ? d.feedback.text.trim().slice(0, MAX_FEEDBACK) : "";
    if (d.decision === "revise" && text) return { allowed: false, revise: { text, scope: d.feedback?.scope ?? "both" } };
    return { allowed: false };
  }

  async check(tool: Tool, args: unknown, preview?: ToolPreview): Promise<boolean> {
    return (await this.decide(tool, args, preview)).allowed;
  }
}
