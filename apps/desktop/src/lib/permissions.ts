import { SHELL_TOOL } from "./format.js";
import type { ApprovedBy } from "../hooks/useTurns.js";

/** "auto-approved · Auto-edit" chip text for a step, or null when it needs no explanation. */
export function approvalChip(by?: ApprovedBy): { text: string; title: string } | null {
  switch (by) {
    case "mode:auto-edit": return { text: "auto-approved · Auto-edit", title: "Ran without asking because Auto-edit mode is on" };
    case "mode:allow-all": return { text: "auto-approved · Allow all", title: "Ran without asking because Allow all mode is on" };
    case "rule": return { text: "auto-approved · saved rule", title: "Ran without asking because of a rule you saved for this folder" };
    default: return null; // "user" (you approved it) and plain read tools need no chip
  }
}

/** The "always allow a command prefix" option is offered only for shell commands that are neither destructive nor external. */
export function canAllowPrefix(tool: string, risk: string, prefix: unknown): prefix is string {
  return typeof prefix === "string" && prefix.trim().length > 0 && SHELL_TOOL.test(tool) && risk !== "destructive" && risk !== "external";
}

/** Display form of a prefix rule: git diff -> git diff … */
export const prefixLabel = (prefix: string) => `${prefix.trim()} …`;
