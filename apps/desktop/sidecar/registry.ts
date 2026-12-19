// ONE tool-registry builder shared by the text agent, task agents and the voice session
// Connected apps use only the shared AiMagic-backed Composio tools, as in the CLI.
import { ToolRegistry, guardConfigDirs, type AgentManager, type MemoryStore, type ModeController, type ModelProvider, type Permissions, type SkillManager, type Tool } from "@coatcard/core";
import { fsTools } from "@coatcard/tools-fs";
import { officeTools } from "@coatcard/tools-office";
import { webTools } from "@coatcard/tools-web";
import { makeAgentTools, makeCreateAgentTool, makeAskUserTool, makeDecideTool, makeExitPlanModeTool, makeMemoryTools, makeSkillTools, makeSpawnAgentTool, type GuardedWorkerPolicy } from "@coatcard/tools-agent";
import { ragTools } from "@coatcard/rag";
import { saveSpecialistReceipt } from "./artifactOps.js";
import { ARTIFACT_TOOLS, readOfficeArtifactReceipt, readOfficeArtifactState, recordArtifact, type OfficeArtifactReceipt } from "./artifacts.js";
import type { McpManager } from "@coatcard/mcp";
import { composioTools } from "./composio.js";
import { guardedWorkersEnabled } from "./guarded-workers.js";

export interface RegistryOptions {
  cwd: string;
  model: ModelProvider;
  permissions: Permissions;
  guardedWorker?: GuardedWorkerPolicy;
  /** Test seam / override for the artifact recorder. */
  record?: (cwd: string, path: string) => Promise<void>;
  /** Receipts for actual native Office tool output, private to this agent run. */
  onOfficeArtifact?: (receipt: OfficeArtifactReceipt) => void;
  /** Extra/replacement base tools (tests). Defaults to the full production set. */
  tools?: Tool[];
  /** Current chat session id: scopes the codebase-search "already seen" state. */
  scope?: () => string | undefined;
  /** Environment (COATCARD_RAG=off removes the search_codebase tools). */
  env?: NodeJS.ProcessEnv;
  /** Permission mode controller: adds exit_plan_mode (advertised only while in plan mode). */
  modes?: ModeController;
  /** Persistent user memory: adds remember / forget / list_memories. */
  memory?: MemoryStore;
  /** Skills: adds use_skill / list_skills (read risk). Write tools are always wrapped to refuse editing .coatcard/{skills,agents,mcp.json,trust.json}. */
  skills?: SkillManager;
  /** Custom agents: adds list_agents and lets spawn_agent run `agent`. */
  agents?: AgentManager;
  /** MCP client: its tools (mcp__<server>__<tool>, risk external unless the user marked them read-only) are kept in sync in this registry. */
  mcp?: McpManager;
  /** Surfaces custom-agent child steps (work log). */
  onAgentStep?: (s: import("@coatcard/tools-agent").ChildStep) => void;
}

const ragOff = (env: NodeJS.ProcessEnv) => /^(off|0|false|no)$/i.test(env.COATCARD_RAG ?? "on");

/** Wrap file-producing tools so that, after a SUCCESSFUL run, the produced path lands in the artifact index. */
const NATIVE_OFFICE = new Set<Tool>(officeTools);
const OFFICE_OUTPUT_TOOLS = new Set(["render_file", "create_docx", "edit_docx", "create_pdf", "assemble_pdf_book", "merge_pdf", "create_xlsx", "edit_xlsx", "create_pptx"]);

export function trackArtifacts(
  tools: Tool[], record: (cwd: string, path: string) => Promise<void> = recordArtifact,
  onOfficeArtifact?: (receipt: OfficeArtifactReceipt) => void,
  nativeOffice: ReadonlySet<Tool> = NATIVE_OFFICE, scope?: RegistryOptions['scope'],
): Tool[] {
  return tools.map((t) => {
    const key = ARTIFACT_TOOLS[t.name];
    if (!key) return t;
    return {
      ...t,
      async run(args: any, ctx) {
        const owner=scope?.();
        const reported = new Set<string>();
        const p = args?.[key];
        const canVerify = onOfficeArtifact && nativeOffice.has(t) && OFFICE_OUTPUT_TOOLS.has(t.name) && typeof p === "string" && p;
        const previous = canVerify ? await readOfficeArtifactState(ctx.cwd, p) : null;
        const out = await t.run(args, { ...ctx, artifactOwner:owner, reportArtifact: (path) => { reported.add(path); } });
        if (canVerify && previous) {
          const receipt = await readOfficeArtifactReceipt(ctx.cwd, p);
          if (receipt && receipt.path === previous.path && receipt.fingerprint !== previous.fingerprint) onOfficeArtifact(receipt);
        }
        if (!reported.size && typeof p === "string" && p) reported.add(p);
        for (const path of reported) {
          if(owner && NATIVE_OFFICE.has(t) && t.name!=="render_file" && !(t.name==="assemble_pdf_book" && (args.layout==="report" || args.expected))) {
            const card=await saveSpecialistReceipt(ctx.cwd,path,owner,t.name);
            ctx.progress?.("artifact","Saved "+card.path,[card]);
            if(!previous && onOfficeArtifact) {
              const receipt=await readOfficeArtifactReceipt(ctx.cwd,path);
              if(receipt) onOfficeArtifact(receipt);
            }
          }
          await record(ctx.cwd,path);
        } // recorder validates containment and never throws
        return out;
      },
    };
  });
}

export function buildRegistry(o: RegistryOptions): ToolRegistry {
  const base = o.tools ?? [
    ...fsTools, ...officeTools, ...composioTools, ...webTools({ env: o.env }), makeDecideTool(), makeAskUserTool(),
    ...(ragOff(o.env ?? process.env) ? [] : ragTools({ scope: o.scope })),
    ...(o.memory ? makeMemoryTools(o.memory) : []),
  ];
  const registry = new ToolRegistry([...guardConfigDirs(trackArtifacts(base, o.record, o.onOfficeArtifact, NATIVE_OFFICE, o.scope), { env: o.env }), ...(o.skills ? makeSkillTools(o.skills) : []), ...(o.agents ? makeAgentTools(o.agents) : [])]);
  if (o.agents) registry.add(makeCreateAgentTool({ agents: o.agents, modes: o.modes, tools: () => registry.list().map((t) => ({ name: t.name, risk: t.risk, description: t.description })) }));
  if (o.modes && !registry.get("exit_plan_mode")) registry.add(makeExitPlanModeTool({ modes: o.modes }));
  o.mcp?.bind(registry);
  const guarded = guardedWorkersEnabled(o.env ?? process.env);
  // Opted-in surfaces without a bound parent run (e.g. legacy Live Voice) never fall back to broad workers.
  if (!guarded || o.guardedWorker) registry.add(makeSpawnAgentTool({
    model: o.model, registry, permissions: o.permissions, cwd: o.cwd, agents: o.agents, skills: o.skills, onStep: o.onAgentStep,
    ...(guarded ? { guardedWorker: o.guardedWorker } : {}),
  }));
  return registry;
}
