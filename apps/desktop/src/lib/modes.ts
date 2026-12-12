/** Permission modes (per workspace). Pure helpers, unit tested. */
export type Mode = "manual" | "auto-edit" | "plan" | "allow-all";

export interface ModeInfo { id: Mode; label: string; short: string; desc: string; warn?: boolean }

export const MODES: ModeInfo[] = [
  { id: "manual", label: "Manual", short: "Manual", desc: "Reading is automatic. Every edit and command asks first." },
  { id: "auto-edit", label: "Auto-edit", short: "Auto-edit", desc: "Edits inside the folder and authorized connected app actions run on their own. Commands still ask unless they only read." },
  { id: "plan", label: "Plan", short: "Plan", desc: "Read-only. The assistant explores, then proposes a plan for you to approve." },
  { id: "allow-all", label: "Allow all", short: "Allow all", desc: "All tool calls, including authorized connected app actions, run without approval prompts.", warn: true },
];

export const MODE_IDS = MODES.map((m) => m.id);
export const isMode = (v: unknown): v is Mode => typeof v === "string" && (MODE_IDS as string[]).includes(v);
export const modeInfo = (m: Mode): ModeInfo => MODES.find((x) => x.id === m) ?? MODES[0]!;

/** Shift+Tab order: manual -> auto-edit -> plan -> manual. Allow-all is never part of the cycle and leaves it for manual. */
const CYCLE: Mode[] = ["manual", "auto-edit", "plan"];
export function nextMode(m: Mode): Mode {
  const i = CYCLE.indexOf(m);
  return i < 0 ? "manual" : CYCLE[(i + 1) % CYCLE.length]!;
}

export const ALLOW_ALL_POINTS = [
  "Maya can run external browser actions, authorized connected app actions, send email, and delete files without asking.",
  "Allow all resets when the app restarts.",
];

/** Short explanation for the `reason` field of a `mode` event. */
export const MODE_REASON: Record<string, string> = {
  "plan-approved": "Plan approved",
  user: "Changed by you",
  startup: "Restored for this folder",
};
