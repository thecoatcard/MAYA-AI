import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Reads COATCARD.md (falling back to AGENT.md) from cwd. Returns "" if neither exists. */
export function loadProjectInstructions(cwd: string): string {
  for (const f of ["COATCARD.md", "AGENT.md"]) {
    const p = join(cwd, f);
    try {
      if (existsSync(p)) {
        const t = readFileSync(p, "utf8").trim();
        if (t) return `Project instructions (${f}):\n${t}`;
      }
    } catch {
      /* unreadable: ignore */
    }
  }
  return "";
}
