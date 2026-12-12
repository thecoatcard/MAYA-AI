// Node sidecar: newline-delimited JSON-RPC over stdio. Owns all secrets.
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { z } from "zod";
import { Agent, MemoryStore, Permissions, RuleStore, SkillManager, AgentManager, desktopMemoryDir, buildSystemPrompt, cachedProjectContext, loadProjectInstructions, loadWorkspaceTrust, modeNote, todoSchema, type ModeController, type Tool } from "@coatcard/core";
import { geminiPoolFromEnv, prewarm } from "@coatcard/models";
import { redactSecrets } from "@coatcard/tools-fs";
import { DECISION_GUIDANCE, MEMORY_GUIDANCE } from "@coatcard/tools-agent";
import * as ragApi from "@coatcard/rag";
import { Rpc, parseLine, userError, type Deps } from "./rpc.js";
import { buildRegistry } from "./registry.js";
import { toolInfos } from "./agents.js";
import { McpManager } from "@coatcard/mcp";
import { realProbes } from "./probes.js";
import { OFFICE_SKILLS_DIR } from "@coatcard/tools-office";
import { webGuidance } from "@coatcard/tools-web";
import { outputRedactionEnv } from "./outputRedact.js";
import { diskSessionStore } from "./sessions.js";
import { Workspace, defaultStateFile } from "./workspace.js";
import type { LiveSession as LiveSessionType, SpeechAudio } from "@coatcard/voice";
import type { TaskTodo } from "./tasks.js";

const TASK_HINT = "You are running as an autonomous background task: work independently, use todo_write for multi-step work, and finish with a concise report of what you did and where any files are.";
export const VOICE_HINT =
  "Voice mode (live audio): respond in 1-3 natural, concise spoken sentences and do not read Markdown formatting, headings, bullet lists, tables, LaTeX, or code blocks aloud. " +
  "Whenever the user asks for an explanation, study notes, code, comparison, or detailed breakdown (e.g. \"explain Java\"), FIRST call display_notes with complete, structured Markdown notes for the screen, and THEN speak a brief 1-3 sentence overview aloud. " +
  "Use use_skill or list_skills when a relevant skill applies, and in PLAN mode call exit_plan_mode once your plan is ready for approval. " +
  "CRITICAL: Voice mode has NO background execution after you speak—speaking without a tool call immediately ends your turn and pauses everything. " +
  "Never say 'I will proceed' or 'I will notify you when done' without calling a tool in that same turn. " +
  "For multi-step work (like drafting multi-module documents or PDFs), call `spawn_agent` to complete the whole task or keep calling tools until every todo is completed, and only speak the final confirmation after the file/tool has succeeded.";

/** Voice-only tools registered on the voice ToolRegistry. */
export function makeVoiceTools(opts: {
  onNote?: (text: string) => void;
  onTodos?: (todos: TaskTodo[]) => void;
  setIncompleteTodos?: (hasIncomplete: boolean) => void;
}): Tool[] {
  return [
    {
      name: "display_notes",
      description: "Display complete, structured Markdown notes, explanations, code, or comparisons on the user's screen during voice mode before speaking a brief overview aloud.",
      risk: "read",
      schema: z.object({
        title: z.string().optional(),
        markdown: z.string().min(1),
      }),
      async run({ title, markdown }) {
        const t = title?.trim();
        opts.onNote?.(t ? `## ${t}\n\n${markdown}` : markdown);
        return "Displayed notes on screen.";
      },
    },
    {
      name: "todo_write",
      description: "Create/replace the whole task list for multi-step work. Keep exactly one item in_progress. Mark each item completed immediately when it is done (do not batch), and set the next one in_progress, by calling this again with the full updated list.",
      risk: "read",
      schema: todoSchema,
      async run({ todos }: { todos: TaskTodo[] }) {
        const done = todos.filter((t) => t.status === "completed").length;
        const remaining = todos.length - done;
        opts.onTodos?.(todos);
        opts.setIncompleteTodos?.(remaining > 0);
        if (remaining > 0) {
          return `Todos updated (${done}/${todos.length} completed, ${remaining} remaining). Do NOT stop to reply to the user—call the next execution tool (such as create_pdf, write_file, or spawn_agent) right now.`;
        }
        return `Todos updated (${todos.length}).`;
      },
    },
  ];
}

function startSidecar() {
  for (const f of [".env", "../../.env"]) {
    if (existsSync(f)) {
      try { process.loadEnvFile(f); } catch { /* ignore */ }
    }
  }

  prewarm(); // TLS/DNS preconnect so the first request skips the handshake

  const workspace = new Workspace({ cwd: process.env.COATCARD_CWD ?? process.cwd(), explicit: !!process.env.COATCARD_CWD, file: defaultStateFile() });

  /**
   * System prompt, rebuilt on every model call so edits to COATCARD.md (memory) apply to a running agent.
   * Stable text first, dynamic (project instructions, task hint) last: keeps the cacheable prefix byte-identical.
   */
  const systemFor = (cwd: string, modes: ModeController, extra = "") => () =>
    buildSystemPrompt({ cwd, persona: "a careful, concise software and office assistant", guidance: [DECISION_GUIDANCE, MEMORY_GUIDANCE, "For requests involving external apps, use composio_connections to check the relevant app's current connection before claiming it is connected or disconnected. If the requested app is not connected (connected is false and isNoAuth is false), call composio_connect with its toolkit slug and appName so the user can authorize it in-chat, then continue the request. Use composio_search to discover an appropriate action, then execute the action when authorized by the current mode. Never claim an action succeeded without its result. Use the available skill and agent catalogues when relevant."], dynamic: [loadProjectInstructions(cwd, { trusted: loadWorkspaceTrust(cwd) }), cachedProjectContext(cwd), modeNote(modes.get()), userMemory.promptBlock(), skills.catalogue(cwd), agents.catalogue(cwd), webGuidance(), extra] });

const scope = () => rpc.sessionId;
const userMemory = new MemoryStore(desktopMemoryDir());
const skills = new SkillManager({ builtinDir: OFFICE_SKILLS_DIR });
const agents = new AgentManager();
const mcp = new McpManager({ cwd: workspace.cwd, env: process.env });
mcp.installExitHook(); // last resort: kill MCP server process trees if we exit without a graceful shutdown
// Tool catalogue for agents.tools / agents.generate (built like a real session, but never run).
const catalogueModel = { generate: async () => { throw new Error("catalogue only"); } };
const agentTools = (cwd: string) => toolInfos(buildRegistry({ cwd, model: catalogueModel, permissions: new Permissions(async () => "deny", ["read"], { cwd }), memory: userMemory, skills, agents, mcp }));

const deps: Deps = {
  workspace,
  userMemory,
  skills,
  agents,
  mcp,
  agentModel: () => geminiPoolFromEnv(),
  agentTools,
  rag: ragApi,
  sessions: diskSessionStore,
  probes: realProbes(() => workspace.cwd),
  makeAgent({ ask, askUser, connectApp, showPreview, cwd, modes, reviewPlan, checkpoints, onText, onDelta, onTool, onToolStart, onToolEnd, onThought, onUsage, onTodos, onOutput, thinking, onAgentStep }) {
    const model = geminiPoolFromEnv();
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
    const base = systemFor(cwd, modes);
    return new Agent({
      model,
      tools: buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp, onAgentStep }),
      permissions,
      checkpoints,
      // "Thinking" is a real thinking budget (send option), not a system-prompt hint: the prompt stays byte-stable.
      get system() { return base(); },
      ctx: { cwd, ask: askUser, connectApp, showPreview, reviewPlan, onOutput },
      onText,
      onDelta,
      onTool: (n, a, s, id) => onTool(n, a, s, id),
      onToolStart,
      onToolEnd,
      onThought,
      onUsage,
      thinking,
      onTodos,
    });
  },
  makeTaskAgent({ taskId, ask, askUser, connectApp, showPreview, reviewPlan, cwd, modes, checkpoints, onTool, onToolStart, onToolEnd, onText, onDelta, onTodos, onOutput, onAgentStep }) {
    const model = geminiPoolFromEnv();
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
    const taskSystem = systemFor(cwd, modes, TASK_HINT);
    return new Agent({
      model,
      tools: buildRegistry({ cwd, model, permissions, scope: () => `task-${taskId}`, modes, memory: userMemory, skills, agents, mcp, onAgentStep }),
      permissions,
      checkpoints,
      // Rebuilt per model call (like chat) so memory and the mode note stay current while the task runs.
      get system() { return taskSystem(); },
      ctx: { cwd, ask: askUser, connectApp, showPreview, reviewPlan, onOutput },
      maxSteps: 60,
      onTool: (n, a, s) => onTool(n, a, s),
      onToolStart,
      onToolEnd,
      onText,
      onDelta,
      onTodos,
    });
  },
  async startVoice({ ask, askUser, connectApp, reviewPlan, events, cwd, modes, onNote, onTodos }) {
    const { LiveSession, liveOptionsFromEnv } = await import("@coatcard/voice");
    const model = geminiPoolFromEnv();
    // Apply the selected mode. Calls that need approval still use an on-screen card.
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
    const tools = buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp });
    let session: LiveSessionType | undefined;
    for (const tool of makeVoiceTools({
      onNote,
      onTodos,
      setIncompleteTodos: (hasIncomplete) => session?.setIncompleteTodos(hasIncomplete),
    })) {
      tools.add(tool);
    }
    session = await LiveSession.start({
      ...liveOptionsFromEnv(),
      system: systemFor(cwd, modes, VOICE_HINT),
      tools,
      permissions,
      ctx: {
        cwd,
        ask: askUser,
        connectApp,
        reviewPlan,
        trustedWorkspace,
        markUntrusted: (source) => permissions.markTainted(source ?? "tool"),
      },
      events,
    });
    return session;
  },
};

// Redact text output. Keep PCM bytes intact when base64 happens to match a redaction pattern.
let redactEnv = outputRedactionEnv(); // recomputed after secrets.apply (new literal values to mask)
const out = (o: unknown) => {
  const line = JSON.stringify(o);
  process.stdout.write((((o as any)?.event === "voice.audio") ? line : redactSecrets(line, redactEnv)) + "\n");
};
const rpc = new Rpc(deps, (event, data) => out({ event, data }));
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const m = parseLine(line);
  if (!m) return out({ event: "error", data: { message: "bad json" } });
  if (m.method === "secrets.apply") {
    // Only the Electron main process may push secrets: it uses string ids "m:<n>", which its rpc_send handler refuses to forward from the renderer.
    if (typeof m.id !== "string" || !m.id.startsWith("m:")) return out({ id: m.id, error: "forbidden" });
    try { const r = rpc.secrets.apply(m.params); redactEnv = outputRedactionEnv(); return out({ id: m.id, result: r }); }
    catch (e) { return out({ id: m.id, error: redactSecrets(e instanceof Error ? e.message : "failed").slice(0, 200) }); }
  }
  const reply = await rpc.handle(m);
  if (m.method === "speech.synthesize" && reply.result) {
    const { pcmBase64, sampleRate } = reply.result as SpeechAudio;
    const id = typeof reply.id === "string" ? redactSecrets(reply.id, redactEnv) : reply.id;
    process.stdout.write(JSON.stringify({ id, result: { pcmBase64, sampleRate } }) + "\n");
    return;
  }
  out(reply);
});
rl.on("close", () => {
  // Give session writes and databases a moment to close cleanly before exiting.
  void rpc.shutdown().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
});
  process.on("uncaughtException", (e) => { const u = userError(e); out({ event: "error", data: { message: `${u.title}: ${u.message}`, error: u } }); });
  process.on("unhandledRejection", (e) => { const u = userError(e); out({ event: "error", data: { message: `${u.title}: ${u.message}`, error: u } }); });
}

if (!process.env.VITEST) startSidecar();
