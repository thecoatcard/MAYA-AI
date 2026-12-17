import type { Transport } from "../transport.js";
import type { AgentInfo, AgentsList, SkillInfo, SkillsList } from "./extensions.js";

export type HelperName = { kind: "agent" | "skill"; name: string };
export type HelperMatch = HelperName & { scope: "project" | "user"; sha256: string };

// A separate, explicit exact-name lookup. Not part of the task prompt or dispatch.
export function parseHelperName(input: string): HelperName | undefined {
  const match = /^(agent|skill):([a-z0-9-]{1,64})$/i.exec(input.trim());
  if (!match) return;
  return { kind: match[1]!.toLowerCase() as HelperName["kind"], name: match[2]!.toLowerCase() };
}

function eligible(x: AgentInfo | SkillInfo | undefined): x is AgentInfo | SkillInfo {
  return !!x && x.status === "enabled" && !x.changed && !x.warnings?.length
    && (x.scope === "project" || x.scope === "user") && /^[0-9a-f]{64}$/.test(x.sha256);
}

const LOCAL_REVIEW_TOOLS = new Set(["read_file", "glob", "grep"]);
function eligibleAgent(x: AgentInfo | undefined): x is AgentInfo {
  return eligible(x) && x.ceiling === "plan" && Array.isArray(x.tools) && x.tools.length > 0
    && x.tools.every((tool) => LOCAL_REVIEW_TOOLS.has(tool)) && !x.mcp?.length && !x.skills?.length;
}
function eligibleSkill(x: SkillInfo | undefined): x is SkillInfo & Pick<HelperMatch, "scope"> {
  return eligible(x) && x.source === x.scope && x.userInvocable === true
    && !x.flags?.length && !x.unsupported?.length;
}

function effectiveMatch<T extends { name: string; status: string }>(items: T[], name: string) {
  // Never fall back around a disabled project definition; the sidecar owns shadow resolution.
  const matches = items.filter((item) => item.name === name && item.status !== "shadowed");
  return matches.length === 1 ? matches[0] : undefined;
}

/** Load only the explicitly requested local catalog, then reject a stale workspace snapshot. No write paths. */
export async function checkTaskHelper(tp: Pick<Transport, "request">, target: HelperName, stillCurrent: () => boolean): Promise<HelperMatch | null | undefined> {
  if (!stillCurrent()) return;
  const before = await tp.request<{ cwd: string }>("workspace.get");
  if (!stillCurrent() || !before?.cwd) return;
  let match: HelperMatch | undefined;
  if (target.kind === "agent") {
    const { agents } = await tp.request<AgentsList>("agents.list", { refresh: true });
    const entry = effectiveMatch(agents, target.name);
    if (eligibleAgent(entry)) match = { ...target, scope: entry.scope, sha256: entry.sha256 };
  } else {
    const { skills } = await tp.request<SkillsList>("skills.list", { refresh: true });
    const entry = effectiveMatch(skills, target.name);
    if (eligibleSkill(entry)) match = { ...target, scope: entry.scope, sha256: entry.sha256 };
  }
  if (!stillCurrent()) return;
  const after = await tp.request<{ cwd: string }>("workspace.get");
  if (!stillCurrent() || before.cwd !== after?.cwd) return;
  return match ?? null;
}

/** A note is selection metadata only, not a grant or an execution token. */
export async function recheckHelperNote(tp: Pick<Transport, "request">, observed: HelperMatch, stillCurrent: () => boolean) {
  const latest = await checkTaskHelper(tp, { kind: observed.kind, name: observed.name }, stillCurrent);
  return latest?.sha256 === observed.sha256 && latest.scope === observed.scope ? latest : undefined;
}
