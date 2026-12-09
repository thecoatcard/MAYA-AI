import { z } from "zod";
import { AGENT_LIMITS, PLAN_BLOCKED_MESSAGE, clampProposal, redactSecrets, type AgentManager, type ModeController, type Risk, type Tool, type ToolInfo } from "@coatcard/core";
import { join } from "node:path";

export interface CreateAgentDeps {
  agents: AgentManager;
  /** Tools that exist right now (name, risk, description). Read at call time so MCP tools are visible. */
  tools: () => ToolInfo[];
  /** Current permission mode; create_agent refuses in plan mode even if somebody calls run() directly. */
  modes?: Pick<ModeController, "get">;
}

const NAME_RE = /^[a-z0-9-]{1,64}$/;
const FORBIDDEN = new Set(["spawn_agent", "exit_plan_mode", "list_agents", "create_agent"]);

export const CREATE_AGENT_DESCRIPTION =
  "Create a reusable Coatcard custom agent (a sub-agent / assistant with its own role prompt, tool allowlist and permission ceiling) for the user. " +
  "This is THE way to create an agent or assistant: it saves <project>/.coatcard/agents/<name>.md (scope=project) or ~/.coatcard/agents/<name>.md (scope=user). " +
  "Do not write agent/assistant files by hand and never use other products' folders or tools (.codemie, .claude, ...). " +
  "`tools` defaults to the read-only set; list a write/shell/external tool only when the job truly needs it - the user is shown exactly which broader tools are requested and must approve them. " +
  "permissionCeiling is plan|manual (default manual); auto-edit needs explicit approval; allow-all is never possible. " +
  "Project agents are saved DISABLED until the user enables them (/agents enable <name> or the Agents page). Existing agents are never overwritten. " +
  "`instructions` is the agent's system prompt (Markdown, max 16 KB): its role, how it works and what its final report must contain; never put secrets in it.";

const schema = z.object({
  name: z.string().regex(NAME_RE, "name must be a-z, 0-9 and - (1-64 characters)"),
  description: z.string().min(1).max(600),
  tools: z.array(z.string().max(AGENT_LIMITS.toolName)).max(AGENT_LIMITS.tools).optional(),
  model: z.string().max(64).optional(),
  permissionCeiling: z.string().max(20).optional(),
  scope: z.enum(["project", "user"]),
  instructions: z.string().min(1).max(AGENT_LIMITS.body),
}).strict();
type Args = z.infer<typeof schema>;

interface Analysis {
  /** Tool names that go into the file (read-only ones, plus the broader ones the user approves by running the call). */
  tools: string[] | undefined;
  readOnly: string[];
  /** write / exec / external tools (and MCP globs) requested: running the call = the user approved these. */
  broader: { name: string; risk: Risk | "mcp" }[];
  ignored: string[];
  ceiling: "plan" | "manual" | "auto-edit";
  ceilingWarning?: string;
  warnings: string[];
}

/** Pure: what a call would create. Uses the same clamp as the AI agent generator (core agentGen.clampProposal). */
export function analyzeCreateAgent(a: Args, infos: ToolInfo[]): Analysis {
  const proposal = { name: a.name, description: a.description, tools: a.tools, model: a.model, permissionCeiling: a.permissionCeiling, body: a.instructions };
  const known = new Map(infos.filter((t) => !FORBIDDEN.has(t.name)).map((t) => [t.name, t]));
  const probe = clampProposal(proposal, infos); // no grant: shows what the clamp alone would drop
  const broader = probe.requestedNotGranted
    .filter((n) => known.has(n) || /^mcp__[A-Za-z0-9_.*-]+$/.test(n))
    .map((n) => ({ name: n, risk: (known.get(n)?.risk ?? "mcp") as Risk | "mcp" }));
  const ignored = probe.requestedNotGranted.filter((n) => !broader.some((b) => b.name === n));
  const wantsAuto = (a.permissionCeiling ?? "").trim() === "auto-edit";
  const final = clampProposal(proposal, infos, broader.map((b) => b.name), wantsAuto ? "auto-edit" : undefined);
  const asked = (a.permissionCeiling ?? "").trim();
  const readOnly = (a.tools ?? []).filter((n, i, all) => all.indexOf(n) === i && known.get(n)?.risk === "read");
  return {
    tools: a.tools?.length ? final.draft.tools : undefined,
    readOnly,
    broader,
    ignored,
    ceiling: final.draft.ceiling,
    ...(asked && asked !== "plan" && asked !== "manual" && asked !== "auto-edit" ? { ceilingWarning: `permissionCeiling "${asked.slice(0, 20)}" is not allowed; manual was used` } : {}),
    warnings: final.warnings,
  };
}

const fileOf = (deps: CreateAgentDeps, cwd: string, a: Args) =>
  a.scope === "project" ? join(cwd, ".coatcard", "agents", `${a.name}.md`) : join(deps.agents.userDir, "agents", `${a.name}.md`);

/** Approval text: exactly what will be created and which broader tools approving grants. */
export function describeCreateAgent(a: Args, an: Analysis, file: string): string {
  const L: string[] = [];
  L.push(`  Create custom agent "${a.name}" (${a.scope} scope) -> ${file}`);
  L.push(`  Description: ${a.description.replace(/\s+/g, " ").slice(0, 200)}`);
  L.push(`  Permission ceiling: ${an.ceiling}${an.ceiling === "auto-edit" ? "  (REQUESTED ABOVE MANUAL: approving allows this agent to auto-edit files)" : ""}`);
  L.push(`  Tools: ${an.tools ? an.tools.join(", ") : "default read-only set"}`);
  if (an.broader.length) L.push(`  APPROVING GRANTS write/exec/external access: ${an.broader.map((b) => `${b.name} [${b.risk}]`).join(", ")}`);
  if (an.ignored.length) L.push(`  Not granted (unknown or not allowed): ${an.ignored.join(", ")}`);
  if (a.scope === "project") L.push("  Saved DISABLED: it only runs after you enable it (/agents enable " + a.name + ").");
  L.push(`  Instructions (${a.instructions.length} chars): ${a.instructions.replace(/\s+/g, " ").slice(0, 300)}${a.instructions.length > 300 ? "..." : ""}`);
  return redactSecrets(L.join("\n"));
}

/** create_agent: write a Coatcard custom agent through AgentManager.save (never through write_file: config dirs are guarded). */
export function makeCreateAgentTool(deps: CreateAgentDeps): Tool<Args> {
  const parse = (args: unknown) => { const r = schema.safeParse(args); return r.success ? r.data : undefined; };
  return {
    name: "create_agent",
    description: CREATE_AGENT_DESCRIPTION,
    risk: "write",
    schema,
    alwaysReview(args) {
      const a = parse(args);
      if (!a) return true;
      try {
        const an = analyzeCreateAgent(a, deps.tools());
        return a.scope === "user" || an.broader.length > 0 || an.ceiling === "auto-edit";
      } catch { return true; }
    },
    // Treat granting broader tools or an auto-edit ceiling as external permission risk.
    riskFor(args) {
      const a = parse(args);
      if (!a) return undefined;
      try {
        const an = analyzeCreateAgent(a, deps.tools());
        return an.broader.length || an.ceiling === "auto-edit" ? "external" : undefined;
      } catch { return "external"; }
    },
    touches(args, ctx) { const a = parse(args); return a ? [fileOf(deps, ctx.cwd, a)] : []; },
    approvalNote(args, ctx) {
      const a = parse(args);
      if (!a) return undefined;
      try { return describeCreateAgent(a, analyzeCreateAgent(a, deps.tools()), fileOf(deps, ctx.cwd, a)); } catch { return undefined; }
    },
    async run(args, ctx) {
      if (deps.modes?.get() === "plan") throw new Error(PLAN_BLOCKED_MESSAGE);
      const a = schema.parse(args);
      for (const [k, v] of [["name", a.name], ["description", a.description], ["instructions", a.instructions], ["tools", (a.tools ?? []).join(" ")]] as const) {
        if (redactSecrets(v) !== v) throw new Error(`Refusing to save: "${k}" contains what looks like a secret or API key. Remove it (agents must never embed credentials) and try again.`);
      }
      const an = analyzeCreateAgent(a, deps.tools());
      if (deps.agents.list(ctx.cwd).some((x) => x.name === a.name && x.scope === a.scope && x.status !== "broken")) {
        throw new Error(`An agent named "${a.name}" already exists in ${a.scope} scope; it was not changed. Pick another name.`);
      }
      const saved = deps.agents.save(ctx.cwd, {
        name: a.name, description: a.description, ...(an.tools ? { tools: an.tools } : {}), ...(a.model ? { model: a.model } : {}),
        ceiling: an.ceiling, body: a.instructions, scope: a.scope, overwrite: false, enable: false,
      });
      const lines = [
        `Created custom agent "${saved.name}" (${saved.scope} scope): ${saved.file}`,
        `Tools: ${saved.tools ? saved.tools.join(", ") : "default read-only set"}. Permission ceiling: ${saved.ceiling}.`,
      ];
      if (an.broader.length) lines.push(`Granted (the user approved): ${an.broader.map((b) => `${b.name} [${b.risk}]`).join(", ")}.`);
      if (an.ignored.length) lines.push(`Not granted (unknown or not allowed): ${an.ignored.join(", ")}.`);
      if (an.ceilingWarning) lines.push(an.ceilingWarning + ".");
      if (saved.status === "disabled" && saved.scope === "project") {
        lines.push(`The agent is DISABLED: project agents only run after the user reviews and enables them. Tell the user to run "/agents enable ${saved.name}" in the CLI or enable it on the Agents page in the desktop app. It cannot be used with spawn_agent until then.`);
      } else if (saved.status !== "enabled") lines.push(`Status: ${saved.status}${saved.reason ? ` (${saved.reason})` : ""}.`);
      else lines.push(`It is enabled and can be run with spawn_agent {agent: "${saved.name}", task}.`);
      return redactSecrets(lines.join("\n"));
    },
  };
}
