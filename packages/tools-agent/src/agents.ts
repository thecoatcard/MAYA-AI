import { z } from "zod";
import { AGENT_LIMITS, redactSecrets, type AgentManager, type Tool } from "@coatcard/core";

/** list_agents (risk read): search the enabled custom agents by name/description (use when the system prompt list says more exist). */
export function makeAgentTools(agents: AgentManager): Tool[] {
  const listAgents: Tool = {
    name: "list_agents",
    description: "List the enabled custom agents that spawn_agent can run (name: description). Optional query filters by name or description.",
    risk: "read",
    schema: z.object({ query: z.string().max(200).optional() }),
    async run({ query }, ctx) {
      const q = (query ?? "").trim().toLowerCase();
      const all = agents.enabled(ctx.cwd);
      const hits = all.filter((a) => !q || `${a.name} ${a.description}`.toLowerCase().includes(q));
      if (!hits.length) return all.length ? `No enabled agent matches "${q.slice(0, 60)}". ${all.length} agents are enabled.` : "No custom agents are enabled.";
      const lines = hits.slice(0, 50).map((a) => `- ${a.name}: ${a.description.slice(0, AGENT_LIMITS.catalogueDescription)}`);
      if (hits.length > lines.length) lines.push(`(+${hits.length - lines.length} more; narrow the query)`);
      return redactSecrets(lines.join("\n"));
    },
  };
  return [listAgents];
}
