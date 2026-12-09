import { advertisedDescription, type SkillInfo, type SkillManager } from "@coatcard/core";

const clip = (t: string, max: number) => (t.length > max ? t.slice(0, max - 3) + "..." : t);

const STATUS_NOTE: Record<string, string> = { enabled: "on ", disabled: "off", shadowed: "shd", broken: "ERR" };

/** One list row: status, name, source, description (or the reason it is not usable). */
export function formatSkillRow(s: SkillInfo): string {
  const tail = s.status === "broken" || s.status === "shadowed" ? s.reason ?? "" : advertisedDescription(s);
  const badges = [s.changed ? "changed" : "", s.flags.includes("has-scripts") ? "scripts" : "", s.unsupported.length ? "claude-only keys ignored" : ""].filter(Boolean);
  return `  [${STATUS_NOTE[s.status]}] ${s.name}  (${s.source})${badges.length ? ` {${badges.join(", ")}}` : ""}  ${clip(tail, 100)}`;
}

export interface SkillsCmdIO {
  mgr: SkillManager;
  cwd: string;
  /** Ask a yes/no question; false on no / closed input. */
  confirm(question: string): Promise<boolean>;
}

export const SKILLS_USAGE = "usage: /skills | /skills show <name> | /skills enable <name> | /skills disable <name> | /skills rescan";

/** /skills [list|show|enable|disable|rescan]. Returns the lines to print. Never throws. */
export async function skillsCommand(rest: string, io: SkillsCmdIO): Promise<string[]> {
  const [sub = "list", name] = rest.trim().split(/\s+/);
  try {
    if (sub === "list" || sub === "") {
      const l = io.mgr.list(io.cwd, true);
      if (!l.length) return ["  no skills found (project: .coatcard/skills, .claude/skills; user: ~/.coatcard/skills, ~/.claude/skills)"];
      const out = l.map(formatSkillRow);
      if (l.some((s) => s.scope === "project" && s.status === "disabled")) out.push("  project skills are off until you review and enable them: /skills enable <name>");
      if (l.some((s) => s.flags.includes("compat-source") && s.status === "disabled")) out.push("  skills from Claude Code folders are off by default (written for another product): /skills enable <name> to opt in per skill, or set COATCARD_CLAUDE_SKILLS=on");
      return out;
    }
    if (sub === "rescan") { io.mgr.invalidate(); return [`  rescanned: ${io.mgr.list(io.cwd, true).length} skills`]; }
    if (!name) return [`  ${SKILLS_USAGE}`];
    if (sub === "show") {
      const d = io.mgr.detail(io.cwd, name);
      return [
        `  ${d.name} (${d.source}, ${d.status}) sha256 ${d.sha256.slice(0, 12)}`, `  ${d.description}`,
        ...(d.flags.length ? [`  flags: ${d.flags.join(", ")}`] : []), ...(d.unsupported.length ? [`  ignored (not supported): ${d.unsupported.join(", ")}`] : []),
        `  files: ${d.files.map((f) => f.path).slice(0, 20).join(", ") || "(only SKILL.md)"}`, "", ...d.body.split("\n").slice(0, 40).map((l) => `  | ${l}`),
      ];
    }
    if (sub === "enable") {
      const d = io.mgr.detail(io.cwd, name);
      if (d.scope === "project") {
        const review = [
          `  Review project skill "${d.name}" (${d.source}) - it comes from this repository and is untrusted text.`, `  ${d.description}`,
          `  files: ${d.files.map((f) => f.path).slice(0, 20).join(", ") || "(only SKILL.md)"}`,
          ...(d.flags.length ? [`  flags: ${d.flags.join(", ")}`] : []),
          "  The first lines of SKILL.md:", ...d.body.split("\n").slice(0, 12).map((l) => `  | ${l}`),
        ];
        review.push("  (Scripts only ever run through the bash tool, which asks first. Run /skills show " + d.name + " to read all of it.)");
        if (!(await io.confirm(review.join("\n") + `\n  enable "${d.name}" and pin sha256 ${d.sha256.slice(0, 12)}? (y/N): `))) return ["  not enabled"];
      }
      const s = io.mgr.enable(io.cwd, name, d.scope === "project" ? d.sha256 : undefined);
      return [`  enabled ${s.name} (${s.source})`];
    }
    if (sub === "disable") { const s = io.mgr.disable(io.cwd, name); return [`  disabled ${s.name} (${s.source})`]; }
    return [`  ${SKILLS_USAGE}`];
  } catch (e) {
    return [`  ${(e as Error).message}`];
  }
}

/** /skill <name> [args]: the framed skill body plus the user's args, as the message to send; or an error line. */
export function invokeSkill(rest: string, mgr: SkillManager, cwd: string): { send?: string; error?: string } {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(rest.trim());
  if (!m) return { error: "usage: /skill <name> [what to do]" };
  const s = mgr.get(cwd, m[1]);
  if (s && !s.userInvocable) return { error: `skill ${m[1]} is model-only (user-invocable: false)` };
  try {
    const r = mgr.load(cwd, m[1], { by: "user" });
    return { send: `${r.text}\n\nThe user invoked the skill "${r.skill.name}"${m[2].trim() ? `: ${m[2].trim()}` : "; follow it for their current request."}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
