// Node sidecar: newline-delimited JSON-RPC over stdio. Owns all secrets.
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
<<<<<<< HEAD
import { Agent, MemoryStore, Permissions, RuleStore, SkillManager, AgentManager, desktopMemoryDir, buildSystemPrompt, cachedProjectContext, loadProjectInstructions, loadWorkspaceTrust, modeNote, type ModeController } from "@coatcard/core";
=======
import { Agent, MemoryStore, Permissions, RuleStore, SkillManager, AgentManager, desktopMemoryDir, buildSystemPromptBounded, cachedProjectContext, loadProjectInstructions, modeNote, type ModeController } from "@coatcard/core";
>>>>>>> ec20a82 (feat(prompt): section-aware overflow and user-visible notice)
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
import type { SpeechAudio } from "@coatcard/voice";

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
const systemFor = (cwd: string, modes: ModeController, toolNames: string[], extra = "", onNotice?: (msg: string) => void) => {
  let lastDroppedKey = "";
  const hasWeb = toolNames.some((n) => n.startsWith("web_"));
  const hasComposio = toolNames.some((n) => n.startsWith("composio_"));
  return () => {
    const { system, dropped } = buildSystemPromptBounded({
      cwd,
      persona: "a careful, concise voice-first software and office assistant (keep chat replies concise; make document bodies thorough)",
      modeNote: modeNote(modes.get(), { hasComposio }),
      toolNames,
      guidance: [DECISION_GUIDANCE, MEMORY_GUIDANCE],
      dynamic: [loadProjectInstructions(cwd, { trusted: loadWorkspaceTrust(cwd) }), cachedProjectContext(cwd), userMemory.promptBlock(), skills.catalogue(cwd), agents.catalogue(cwd), hasWeb ? webGuidance() : undefined, extra],
    });
    const key = dropped.join("|");
    if (dropped.length > 0 && key !== lastDroppedKey) {
      lastDroppedKey = key;
      onNotice?.(`System prompt exceeded limit; dropped/truncated: ${dropped.join(", ")}`);
    }
    return system;
  };
};

const TASK_HINT = "You are running as an autonomous background task: work independently, use todo_write for multi-step work, and finish with a concise report of what you did and where any files are.";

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
  makeAgent({ ask, askUser, showPreview, cwd, modes, reviewPlan, checkpoints, onText, onDelta, onTool, onToolStart, onToolEnd, onThought, onUsage, onTodos, onOutput, thinking, onAgentStep, onNotice }) {
    const model = geminiPoolFromEnv();
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
    const tools = buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp, onAgentStep });
    const base = systemFor(cwd, modes, tools.list().map((t) => t.name), "", onNotice);
    return new Agent({
      model,
      tools,
      permissions,
      checkpoints,
      // "Thinking" is a real thinking budget (send option), not a system-prompt hint: the prompt stays byte-stable.
      get system() { return base(); },
      ctx: { cwd, ask: askUser, showPreview, reviewPlan, onOutput },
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
  makeTaskAgent({ taskId, ask, askUser, showPreview, reviewPlan, cwd, modes, checkpoints, onTool, onToolStart, onToolEnd, onText, onDelta, onTodos, onOutput, onAgentStep, onNotice }) {
    const model = geminiPoolFromEnv();
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
    const tools = buildRegistry({ cwd, model, permissions, scope: () => `task-${taskId}`, modes, memory: userMemory, skills, agents, mcp, onAgentStep });
    const taskSystem = systemFor(cwd, modes, tools.list().map((t) => t.name), TASK_HINT, onNotice);
    return new Agent({
      model,
      tools,
      permissions,
      checkpoints,
      // Rebuilt per model call (like chat) so memory and the mode note stay current while the task runs.
      get system() { return taskSystem(); },
      ctx: { cwd, ask: askUser, showPreview, reviewPlan, onOutput },
      maxSteps: 60,
      onTool: (n, a, s) => onTool(n, a, s),
      onToolStart,
      onToolEnd,
      onText,
      onDelta,
      onTodos,
    });
  },
  async startVoice({ ask, askUser, events, cwd, modes }) {
    const { LiveSession, liveOptionsFromEnv } = await import("@coatcard/voice");
    const model = geminiPoolFromEnv();
    // Apply the selected mode. Calls that need approval still use an on-screen card.
<<<<<<< HEAD
    const trustedWorkspace = loadWorkspaceTrust(cwd);
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd, trustedWorkspace });
    if (!trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
=======
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
    const tools = buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp });
>>>>>>> 16d9466 (feat(prompt): tool-derived guidance gating and chat-scoped persona)
    return LiveSession.start({
      ...liveOptionsFromEnv(),
      system: systemFor(cwd, modes, tools.list().map((t) => t.name))(),
      tools,
      permissions,
      ctx: { cwd, ask: askUser },
      events,
    });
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
