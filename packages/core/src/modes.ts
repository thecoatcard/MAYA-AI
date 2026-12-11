import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * manual     read tools auto; write/exec prompt each time.
 * auto-edit  file-edit tools auto-approved inside the workspace; bash only when its per-call risk is "read".
 * allow-all  all tool calls auto-approved, including external and destructive calls. Never persisted.
 * plan       read-only: write/exec/external calls are refused with a tool error (no prompt) until exit_plan_mode is approved.
 */
export type PermissionMode = "manual" | "auto-edit" | "allow-all" | "plan";
export const PERMISSION_MODES: readonly PermissionMode[] = ["manual", "auto-edit", "allow-all", "plan"];
export const isPermissionMode = (v: unknown): v is PermissionMode => typeof v === "string" && (PERMISSION_MODES as readonly string[]).includes(v);
/** Modes that may be written to <cwd>/.coatcard/settings.json (allow-all never is). */
export const PERSISTABLE_MODES: readonly PermissionMode[] = ["manual", "auto-edit", "plan"];
export type ModeReason = "user" | "plan-approved" | "startup";

export const PLAN_BLOCKED_MESSAGE = "Plan mode is active: only read-only tools are allowed. Finish exploring, then call exit_plan_mode with your plan.";

/** Human text for what each mode auto-approves (UI / docs / CLI). */
export const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  manual: "Read tools run freely; every write or command asks first.",
  "auto-edit": "File edits inside the workspace are auto-approved; commands only when read-only (e.g. git status); connected app actions run automatically.",
  "allow-all": "All tool calls are auto-approved, including external actions and destructive commands. This mode lasts until you switch modes, change folders, or restart.",
  plan: "Read-only exploration: writes, commands and external actions are blocked (no prompts) until you approve a plan.",
};

/** Next mode in the Shift+Tab / `/mode` cycle. */
export const nextMode = (m: PermissionMode): PermissionMode => PERMISSION_MODES[(PERMISSION_MODES.indexOf(m) + 1) % PERMISSION_MODES.length];

/** One-paragraph note for the dynamic tail of the system prompt (never the stable prefix). */
export function modeNote(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "Mode: PLAN (read-only). Explore with read-only tools and codebase search (search_codebase). Ask clarifying questions with ask_user when the request is ambiguous. Do not try to write files or run modifying commands: they are refused. When you have a concrete plan, finish by calling exit_plan_mode with the plan in Markdown, and wait for the user's decision.";
    case "auto-edit":
      return "Mode: auto-edit. File edits inside the working directory and read-only commands run without asking; Composio actions run automatically. Other external actions and commands follow their normal approval rules.";
    case "allow-all":
      return "Mode: allow-all. All tool calls are approved automatically, including external actions and destructive commands. Stay within the user's request.";
    default:
      return "Mode: manual. Reads run freely; writes, commands and external actions need the user's approval.";
  }
}

export type ModeListener = (mode: PermissionMode, reason: ModeReason | undefined, prev: PermissionMode) => void;

/** Holds the current permission mode; shared by Permissions, the Agent and hosts (CLI, sidecar). */
export class ModeController {
  private mode: PermissionMode;
  private listeners = new Set<ModeListener>();
  constructor(initial: PermissionMode = "manual") {
    this.mode = isPermissionMode(initial) ? initial : "manual";
  }
  get(): PermissionMode { return this.mode; }
  /** Change the mode (no-op + no event when unchanged). Throws for an unknown mode. */
  set(mode: PermissionMode, reason?: ModeReason): PermissionMode {
    if (!isPermissionMode(mode)) throw new Error(`Unknown mode: ${String(mode).slice(0, 40)}`);
    if (mode === this.mode) return mode;
    const prev = this.mode;
    this.mode = mode;
    for (const l of [...this.listeners]) { try { l(mode, reason, prev); } catch { /* a bad listener must not break the switch */ } }
    return mode;
  }
  subscribe(fn: ModeListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
}

// ---- per-workspace settings: <cwd>/.coatcard/settings.json {mode} ----

export const settingsFile = (cwd: string) => join(cwd, ".coatcard", "settings.json");
const MAX_SETTINGS_BYTES = 64 * 1024;

function readSettings(cwd: string): Record<string, unknown> {
  try {
    const t = readFileSync(settingsFile(cwd), "utf8");
    if (t.length > MAX_SETTINGS_BYTES) return {};
    const j = JSON.parse(t);
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

/** Atomic (tmp + rename) synchronous JSON write; creates the directory. */
export function atomicWriteJsonSync(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 1));
    renameSync(tmp, file);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** The workspace's saved mode, or "manual". allow-all (or anything unknown) is never honoured from disk. */
export function loadWorkspaceMode(cwd: string): PermissionMode {
  const m = readSettings(cwd).mode;
  return isPermissionMode(m) && PERSISTABLE_MODES.includes(m) ? m : "manual";
}

/** Persist the workspace's mode (other settings keys are kept). allow-all is silently not persisted; returns whether it was written. */
export function saveWorkspaceMode(cwd: string, mode: PermissionMode): boolean {
  if (!PERSISTABLE_MODES.includes(mode)) return false;
  try {
    atomicWriteJsonSync(settingsFile(cwd), { ...readSettings(cwd), mode });
    return true;
  } catch { return false; }
}

/** Whether the user has explicitly trusted this workspace (default: false). */
export function loadWorkspaceTrust(cwd: string): boolean {
  return readSettings(cwd).trusted === true;
}

/** Persist explicit workspace trust in <cwd>/.coatcard/settings.json. */
export function saveWorkspaceTrust(cwd: string, trusted: boolean): boolean {
  try {
    atomicWriteJsonSync(settingsFile(cwd), { ...readSettings(cwd), trusted: !!trusted });
    return true;
  } catch { return false; }
}
