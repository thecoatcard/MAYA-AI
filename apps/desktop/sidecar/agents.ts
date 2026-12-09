// RPC surface for custom agents (docs/EXTENSIBILITY.md section 3). Kept out of rpc.ts so the shared file only holds wiring.
import { copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  AGENT_FORBIDDEN_TOOLS, AGENT_LIMITS, agentRoots, generateAgentDraft,
  type AgentDetail, type AgentInfo, type AgentManager, type GeneratedAgent, type ModelProvider, type ToolInfo, type ToolRegistry,
} from "@coatcard/core";
import { readFileSync } from "node:fs";

const agentName = z.string().regex(/^[a-z0-9-]{1,64}$/, "invalid agent name");
const scope = z.enum(["project", "user"]);
const toolName = z.string().regex(/^[A-Za-z0-9_.*-]{1,100}$/);

/** zod params for agents.* (merged into the Rpc schema table). */
export const agentSchemas = {
  "agents.list": z.object({ refresh: z.boolean().optional() }).strict(),
  "agents.get": z.object({ name: agentName, scope: scope.optional() }).strict(),
  "agents.enable": z.object({ name: agentName, sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
  "agents.disable": z.object({ name: agentName }).strict(),
  "agents.tools": z.object({}).strict(),
  "agents.generate": z.object({
    description: z.string().trim().min(1).max(2000),
    /** Tool names (or mcp__server__* patterns) the user ticked: the only way a generated agent can exceed read-only. */
    grant: z.array(toolName).max(AGENT_LIMITS.tools).optional(),
    /** Ceiling the user explicitly chose (without it the draft is clamped to manual or lower). */
    ceiling: z.enum(["plan", "manual", "auto-edit"]).optional(),
  }).strict(),
  "agents.save": z.object({
    name: agentName,
    description: z.string().min(1).max(2000),
    tools: z.array(toolName).max(AGENT_LIMITS.tools).optional(),
    model: z.string().max(64).optional(),
    ceiling: z.enum(["plan", "manual", "auto-edit"]),
    skills: z.array(agentName).max(40).optional(),
    mcp: z.array(z.string().max(64)).max(20).optional(),
    maxSteps: z.number().int().min(1).max(AGENT_LIMITS.maxSteps).optional(),
    body: z.string().max(AGENT_LIMITS.body * 2),
    scope,
    overwrite: z.boolean().optional(),
    enable: z.boolean().optional(),
  }).strict(),
  "agents.delete": z.object({ name: agentName, scope: scope.optional() }).strict(),
} as const;

export type AgentsMethod = keyof typeof agentSchemas;
export const isAgentsMethod = (m: string): m is AgentsMethod => Object.hasOwn(agentSchemas, m);

export interface AgentsHost {
  mgr: AgentManager;
  /** Model used by agents.generate. Absent/throwing = "no model configured". */
  model?: () => ModelProvider;
  /** Built-in tool catalogue for checkboxes + generation (names, risk, description). */
  tools?: (cwd: string) => ToolInfo[];
  log?: (title: string, ok: boolean) => void;
}

/** {name, risk, description} for every tool a custom agent may be granted (spawn_agent / exit_plan_mode / list_agents are never offered). */
export function toolInfos(reg: ToolRegistry): ToolInfo[] {
  return reg.list()
    .filter((t) => !AGENT_FORBIDDEN_TOOLS.has(t.name))
    .map((t) => ({ name: t.name, risk: t.risk, description: t.description.replace(/\s+/g, " ").trim().slice(0, 200) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export interface AgentsListResult { agents: AgentInfo[]; warnings: string[]; roots: { scope: string; dir: string }[]; limits: { body: number; description: number; maxSteps: number; concurrent: number } }

/** Move an agent file to <cwd>/.coatcard/trash (recoverable), never unlinking it. */
export async function trashAgentFile(cwd: string, a: AgentInfo, now = new Date()): Promise<string> {
  const trashDir = join(realpathSync.native(cwd), ".coatcard", "trash");
  await mkdir(trashDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const base = `agent-${a.scope}-${a.name}.md`;
  let dest = join(trashDir, `${stamp}__${base}`);
  for (let i = 1; ; i++) { try { realpathSync.native(dest); dest = join(trashDir, `${stamp}-${i}__${base}`); } catch { break; } }
  try { await rename(a.file, dest); }
  catch (e: any) {
    if (e?.code !== "EXDEV") throw e;
    await copyFile(a.file, dest);
    await unlink(a.file);
  }
  await writeFile(`${dest}.json`, JSON.stringify({ original: a.file, scope: a.scope, name: a.name, deletedAt: now.toISOString() })).catch(() => {});
  return join(".coatcard", "trash", dest.slice(trashDir.length + 1)).replace(/\\/g, "/");
}

/** Dispatch a validated agents.* call. Throws Error with a user-presentable message on failure. */
export async function handleAgents(h: AgentsHost, method: AgentsMethod, p: any, cwd: string): Promise<unknown> {
  const { mgr } = h;
  switch (method) {
    case "agents.list": {
      const scan = mgr.scan(cwd, !!p.refresh);
      return {
        agents: scan.agents, warnings: scan.warnings, roots: agentRoots(cwd, mgr.userDir).map((r) => ({ scope: r.scope, dir: r.dir })),
        limits: { body: AGENT_LIMITS.body, description: AGENT_LIMITS.description, maxSteps: AGENT_LIMITS.maxSteps, concurrent: AGENT_LIMITS.concurrent },
      } satisfies AgentsListResult;
    }
    case "agents.get": {
      const agent: AgentDetail = mgr.detail(cwd, p.name, p.scope);
      return { agent, file: readFileSync(agent.file, "utf8").slice(0, AGENT_LIMITS.file) };
    }
    case "agents.enable": {
      const agent = mgr.enable(cwd, p.name, p.sha256);
      h.log?.(`Agent enabled: ${p.name}`, true);
      return { ok: true, agent };
    }
    case "agents.disable": {
      const agent = mgr.disable(cwd, p.name);
      h.log?.(`Agent disabled: ${p.name}`, true);
      return { ok: true, agent };
    }
    case "agents.tools":
      return { tools: h.tools?.(cwd) ?? [] };
    case "agents.generate": {
      let model: ModelProvider;
      try { model = h.model!(); } catch { throw new Error("No model is configured, so an agent cannot be generated. Check your API key settings."); }
      if (!model) throw new Error("No model is configured, so an agent cannot be generated.");
      const g: GeneratedAgent = await generateAgentDraft({ model, description: p.description, tools: h.tools?.(cwd) ?? [], grant: p.grant, ceiling: p.ceiling });
      h.log?.("Agent draft generated (not saved)", true);
      return g; // a draft only: nothing is written
    }
    case "agents.save": {
      const agent = mgr.save(cwd, p);
      h.log?.(`Agent saved: ${agent.name} (${agent.scope}${agent.status === "enabled" ? ", enabled" : ""})`, true);
      return { ok: true, agent };
    }
    case "agents.delete": {
      const a = mgr.list(cwd, true).find((x) => x.name === p.name && x.status !== "shadowed" && (!p.scope || x.scope === p.scope));
      if (!a) throw new Error(`Unknown agent: ${String(p.name).slice(0, 64)}`);
      const trashPath = await trashAgentFile(cwd, a);
      mgr.forget(cwd, a.name, a.scope);
      h.log?.(`Agent deleted: ${a.name} (moved to trash)`, true);
      return { ok: true, method: "coatcard-trash", trashPath };
    }
  }
}
