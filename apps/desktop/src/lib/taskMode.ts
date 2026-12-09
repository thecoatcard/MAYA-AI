import { MODES, isMode, modeInfo, type Mode } from "./modes.js";
import { modeBlurb } from "./tasks.js";

/**
 * The permission mode of ONE task (new-task box, task cards). Pure helpers, unit tested.
 * Default for a new task = the current global mode, which the backend snapshots itself, so nothing is sent unless the user
 * picked a mode here. "Allow all" is only ever sent together with `confirmAllowAll: true` (set after the confirmation step).
 */
export interface TaskModeParams { mode?: Mode; confirmAllowAll?: true }

/** `picked` = what the user chose in the picker (null = leave the default); `confirmed` = they went through the Allow all confirmation. */
export function createModeParams(picked: Mode | null, confirmed: boolean): TaskModeParams | { error: string } {
  if (picked === null) return {};
  if (!isMode(picked)) return { error: "Unknown mode." };
  if (picked === "allow-all") return confirmed ? { mode: picked, confirmAllowAll: true } : { error: "Allow all needs your confirmation first." };
  return { mode: picked };
}

/** Params of tasks.setMode for the same rules. */
export function setModeParams(id: string, mode: Mode, confirmed: boolean): { id: string; mode: Mode; confirmAllowAll?: true } | { error: string } {
  const p = createModeParams(mode, confirmed);
  return "error" in p ? p : { id, ...p, mode };
}

/** Mode shown in the picker: the user's pick, else the global mode. */
export const effectiveMode = (picked: Mode | null, global: Mode): Mode => picked ?? global;

/** Does picking `next` need the Allow all confirmation (i.e. it is not already the effective mode)? */
export const needsAllowAllConfirm = (next: Mode, current: Mode) => next === "allow-all" && current !== "allow-all";

/** Helper line under the new-task box: describes the SELECTED mode of this task, not the global one. */
export function taskModeLine(mode: Mode): string {
  const b = modeBlurb(mode);
  return `${b.label} for this task: ${b.text}`;
}

export const taskModeLabel = (mode: Mode | undefined): string => (mode ? modeInfo(mode).label : "Manual");
export const TASK_MODES = MODES;
