import { AGENT_FORBIDDEN_TOOLS, type AgentInfo, type AgentManager, type GeneratedAgent, type ToolInfo, type ToolRegistry } from "@coatcard/core";

const clip = (t: string, max: number) => (t.length > max ? t.slice(0, max - 3) + "..." : t);
const STATUS_NOTE: Record<string, string> = { enabled: "on ", disabled: "off", shadowed: "shd", broken: "ERR" };

/** Built-in tool catalogue (name, risk, description) a custom agent may be granted. */
export function toolInfosOf(reg: ToolRegistry): ToolInfo[] {
  return reg.list().filter((t) => !AGENT_FORBIDDEN_TOOLS.has(t.name)).map((t) => ({ name: t.name, risk: t.risk, description: t.description.replace(/\s+/g, " ").slice(0, 160) })).sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function formatAgentRow(a: AgentInfo): string {
  const tail = a.status === "broken" || a.status === "shadowed" ? a.reason ?? "" : a.description;
  const badges = [a.changed ? "changed" : "", a.ceiling !== "manual" ? `ceiling:${a.ceiling}` : ""].filter(Boolean);
  return `  [${STATUS_NOTE[a.status]}] ${a.name}  (${a.scope})${badges.length ? ` {${badges.join(", ")}}` : ""}  ${clip(tail, 100)}`;
}

export interface AgentsCmdIO {
  mgr: AgentManager;
  cwd: string;
  /** Ask a yes/no question; false on no / closed input. */
  confirm(question: string): Promise<boolean>;
  /** Ask for a line of text; null on closed input. */
  prompt(question: string): Promise<string | null>;
  /** Draft an agent from a description (model call + server-side clamp). Absent => `new` explains that no model is available. */
  generate?(description: string): Promise<GeneratedAgent>;
}

export const AGENTS_USAGE = "usage: /agents | /agents show <name> | /agents enable <name> | /agents disable <name> | /agents new | /agents rescan";

/** /agents [list|show|enable|disable|new|rescan]. Returns the lines to print. Never throws. */
export async function agentsCommand(rest: string, io: AgentsCmdIO): Promise<string[]> {
  const [sub = "list", name] = rest.trim().split(/\s+/);
  try {
    if (sub === "list" || sub === "") {
      const l = io.mgr.list(io.cwd, true);
      if (!l.length) return ["  no custom agents (project: .coatcard/agents/<name>.md, user: ~/.coatcard/agents/<name>.md); create one with /agents new"];
      const out = l.map(formatAgentRow);
      if (l.some((a) => a.scope === "project" && a.status === "disabled")) out.push("  project agents are off until you review and enable them: /agents enable <name>");
      return out;
    }
    if (sub === "rescan") { io.mgr.invalidate(); return [`  rescanned: ${io.mgr.list(io.cwd, true).length} agents`]; }
    if (sub === "new") return await newAgent(io);
    if (!name) return [`  ${AGENTS_USAGE}`];
    if (sub === "show") {
      const d = io.mgr.detail(io.cwd, name);
      return [
        `  ${d.name} (${d.scope}, ${d.status}) sha256 ${d.sha256.slice(0, 12)}`, `  ${d.description}`,
        `  tools: ${d.tools ? d.tools.join(", ") || "(none)" : "(default: read-only tools)"}`,
        `  ceiling: ${d.ceiling}   model: ${d.model}${d.skills ? `   skills: ${d.skills.join(", ")}` : ""}${d.mcp ? `   mcp: ${d.mcp.join(", ")}` : ""}`,
        ...(d.warnings.length ? [`  warnings: ${d.warnings.join("; ")}`] : []), "", ...d.body.split("\n").slice(0, 40).map((l) => `  | ${l}`),
      ];
    }
    if (sub === "enable") {
      const d = io.mgr.detail(io.cwd, name);
      if (d.scope === "project") {
        const review = [
          `  Review project agent "${d.name}" - it comes from this repository and is untrusted text.`, `  ${d.description}`,
          `  tools: ${d.tools ? d.tools.join(", ") || "(none)" : "(default: read-only tools)"}   ceiling: ${d.ceiling}`,
          "  The first lines of its prompt:", ...d.body.split("\n").slice(0, 12).map((l) => `  | ${l}`),
          `  (Run /agents show ${d.name} to read all of it. It can never exceed its tool list or the ceiling, and your current mode still caps it.)`,
        ];
        if (!(await io.confirm(review.join("\n") + `\n  enable "${d.name}" and pin sha256 ${d.sha256.slice(0, 12)}? (y/N): `))) return ["  not enabled"];
      }
      const a = io.mgr.enable(io.cwd, name, d.scope === "project" ? d.sha256 : undefined);
      return [`  enabled ${a.name} (${a.scope})`];
    }
    if (sub === "disable") { const a = io.mgr.disable(io.cwd, name); return [`  disabled ${a.name} (${a.scope})`]; }
    return [`  ${AGENTS_USAGE}`];
  } catch (e) {
    return [`  ${(e as Error).message}`];
  }
}

async function newAgent(io: AgentsCmdIO): Promise<string[]> {
  if (!io.generate) return ["  generating agents needs a model; none is available"];
  const desc = (await io.prompt("  describe the agent you want: "))?.trim();
  if (!desc) return ["  cancelled"];
  const g = await io.generate(desc);
  const draft = { ...g.draft, tools: [...g.draft.tools] };
  const out = [`  draft: ${draft.name} - ${draft.description}`, `  tools: ${draft.tools.join(", ")}   ceiling: ${draft.ceiling}`];
  if (g.requestedNotGranted.length) {
    out.push(`  the model also asked for: ${g.requestedNotGranted.join(", ")} (not granted)`);
    const want = (await io.prompt("  grant any of these? comma-separated names, empty = none: "))?.split(/[\s,]+/).filter(Boolean) ?? [];
    for (const w of want) if (g.requestedNotGranted.includes(w) && !draft.tools.includes(w)) draft.tools.push(w);
  }
  out.push("  prompt:", ...draft.body.split("\n").slice(0, 15).map((l) => `  | ${l}`));
  const scopeAns = ((await io.prompt("  save to (p)roject or (u)ser? [p/u, empty = cancel]: ")) ?? "").trim().toLowerCase();
  const scope = scopeAns.startsWith("p") ? "project" : scopeAns.startsWith("u") ? "user" : undefined;
  if (!scope) return [...out, "  not saved"];
  const enable = await io.confirm(`  enable it now (you just wrote it)? (y/N): `);
  const exists = io.mgr.list(io.cwd, true).some((a) => a.name === draft.name && a.scope === scope);
  if (exists && !(await io.confirm(`  an agent named "${draft.name}" already exists in ${scope} scope; overwrite? (y/N): `))) return [...out, "  not saved"];
  const a = io.mgr.save(io.cwd, { ...draft, scope, enable, overwrite: exists });
  return [...out, `  saved ${a.file} (${a.status}${a.status !== "enabled" ? "; enable it with /agents enable " + a.name : ""})`];
}

/** /agent <name> <task>: the message that makes the model call spawn_agent for this agent (one code path, one approval flow); or an error line. */
export function invokeAgent(rest: string, mgr: AgentManager, cwd: string): { send?: string; error?: string } {
  const m = /^(\S+)\s+([\s\S]+)$/.exec(rest.trim());
  if (!m) return { error: "usage: /agent <name> <task>" };
  const a = mgr.get(cwd, m[1]);
  if (!a) return { error: `unknown agent ${m[1]}; see /agents` };
  if (a.status !== "enabled") return { error: `agent ${a.name} is not enabled (${a.reason ?? "disabled"}); use /agents enable ${a.name}` };
  return { send: `Use the spawn_agent tool with agent="${a.name}" for the following task, then report its result to me:\n\n${m[2].trim()}` };
}
