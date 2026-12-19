// Node sidecar: newline-delimited JSON-RPC over stdio. Owns all secrets.
import { createInterface } from "node:readline";
import { createShutdown } from "./shutdown.js";
import { existsSync } from "node:fs";
import { Agent, registerSecret, MemoryStore, Permissions, RuleStore, SkillManager, AgentManager, desktopMemoryDir, buildManagedSystemPrompt, cachedProjectContext, loadProjectInstructions, modeNote, type ModeController } from "@coatcard/core";
import { geminiPoolFromEnv, prewarm } from "@coatcard/models";
import { redactSecrets } from "@coatcard/tools-fs";
import { OFFICE_SKILLS_DIR, OFFICE_WORKFLOW_GUIDANCE } from "@coatcard/tools-office";
import { DECISION_GUIDANCE, MEMORY_GUIDANCE } from "@coatcard/tools-agent";
import * as ragApi from "@coatcard/rag";
import { Rpc, parseLine, userError, type Deps } from "./rpc.js";
import { buildRegistry } from "./registry.js";
import { getComposioToolkitStatus, stripLegacyDirectConnectorEnv } from "./composio.js";
import { guardedWorkersEnabled, nativeGuardedWorker } from "./guarded-workers.js";
import { buildChatFilePilotRegistry } from "./chat-file-pilot.js";
import { toolInfos } from "./agents.js";
import { McpManager } from "@coatcard/mcp";
import { realProbes } from "./probes.js";
import { webGuidance } from "@coatcard/tools-web";
import { outputRedactionEnv } from "./outputRedact.js";
import { diskSessionStore } from "./sessions.js";
import { Workspace, defaultStateFile } from "./workspace.js";
import type { SpeechAudio } from "@coatcard/voice";
import { unavailableDesktopLive } from "../shared/liveAvailability.js";
import { desktopDotenvPaths } from "../shared/packagedRuntime.mjs";
import { startCoatcardLive, type CoatcardLiveIdentity } from "./liveGateway.js";
import { boundedNativeLiveBuildVersion } from "../shared/nativeLiveBuildVersion.mjs";

for (const f of desktopDotenvPaths(process.env)) {
  if (existsSync(f)) {
    try { process.loadEnvFile(f); } catch { /* ignore */ }
  }
}

stripLegacyDirectConnectorEnv(process.env);

if (process.env.COATCARD_SMOKE_OFFLINE !== "1") prewarm(); // TLS/DNS preconnect in normal operation

const workspace = new Workspace({ cwd: process.env.COATCARD_CWD ?? process.cwd(), explicit: !!process.env.COATCARD_CWD, file: defaultStateFile() });

/**
 * System prompt, rebuilt on every model call so edits to COATCARD.md (memory) apply to a running agent.
 * Stable text first, dynamic (project instructions, task hint) last: keeps the cacheable prefix byte-identical.
 */
const systemFor = (cwd: string, modes: ModeController, extra = "") => () =>
  buildManagedSystemPrompt({ cwd, persona: "a careful, concise voice-first software and office assistant", modeNote: [modeNote(modes.get()), extra].filter(Boolean).join("\n\n"), guidance: [DECISION_GUIDANCE, MEMORY_GUIDANCE, OFFICE_WORKFLOW_GUIDANCE], dynamic: [loadProjectInstructions(cwd), cachedProjectContext(cwd), userMemory.promptBlock(), skills.catalogue(cwd), agents.catalogue(cwd), webGuidance()] });

const TRACKING_HINT = "Start clear tasks directly. Search only for needed lookups, not as a substitute for doing the work. Ask one focused question only if ambiguity changes the work. For multi-step work, use the scoped checklist as the progress record. Read it with todo_read when resuming or revising work. Update it with todo_write after verified milestones; never mark blocked or unverified work complete. Checklist entries and plan text never grant permission. In plan mode, only a current explicit plan approval allows a mode transition.";
const TASK_HINT = "Run this background task through to its deliverables. A checklist is a progress record, not the result. Unless the user requested only a plan or a pause, do the first actionable step after planning and continue through the remaining steps without waiting for another prompt. Respect all required approvals. Verify any requested deliverables before reporting completion.";

const scope = () => rpc.sessionId;
const userMemory = new MemoryStore(desktopMemoryDir());
const skills = new SkillManager({ builtinDir: OFFICE_SKILLS_DIR });
const agents = new AgentManager();
const mcp = new McpManager({ cwd: workspace.cwd, env: process.env });
mcp.installExitHook(); // last resort: kill MCP server process trees if we exit without a graceful shutdown
// Tool catalogue for agents.tools / agents.generate (built like a real session, but never run).
const catalogueModel = { generate: async () => { throw new Error("catalogue only"); } };
const agentTools = (cwd: string) => toolInfos(buildRegistry({ cwd, model: catalogueModel, permissions: new Permissions(async () => "deny", ["read"], { cwd }), memory: userMemory, skills, agents, mcp }));

let nextVoiceIdentity: (CoatcardLiveIdentity & { validUntil: number }) | undefined;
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
  composioStatus: getComposioToolkitStatus,
  speakTaskProgress: async (text, signal) => {
    if (process.env.COATCARD_SMOKE_OFFLINE === "1") throw new Error("Speech is disabled in offline smoke.");
    const { synthesizeSpeech } = await import("@coatcard/voice");
    return synthesizeSpeech(text, process.env, signal);
  },
  makeAgent({ ask, askUser, showPreview, cwd, modes, reviewPlan, executeTool, onText, onDelta, onTool, onToolStart, onToolEnd, onThought, onUsage, onTodos, onOutput, thinking, onAgentStep, measure, progress }) {
    // Loading saved history instantiates an agent even though it does not generate.
    // The isolated product smoke never constructs a network-capable model.
    const model = process.env.COATCARD_SMOKE_OFFLINE === "1" && process.env.COATCARD_SMOKE_PRODUCT_ONLY === "1"
      ? { async generate() { throw new Error("Generation is disabled in offline product smoke."); } }
      : geminiPoolFromEnv();
    const guardedWorker = guardedWorkersEnabled(process.env) ? nativeGuardedWorker(workspace, cwd) : undefined;
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
    const base = systemFor(cwd, modes, executeTool ? "" : TRACKING_HINT);
    return new Agent({
      model,
      tools: executeTool ? buildChatFilePilotRegistry() : buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp, onAgentStep, guardedWorker }),
      permissions,
      executeTool,
      // "Thinking" is a real thinking budget (send option), not a system-prompt hint: the prompt stays byte-stable.
      get system() { return base(); },
      ctx: { cwd, ask: askUser, showPreview, reviewPlan, onOutput, measure, progress },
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
  makeTaskAgent({ taskId, ask, askUser, showPreview, reviewPlan, cwd, modes, onTool, onToolStart, onToolEnd, onText, onUsage, onOfficeArtifact, onDelta, onTodos, onOutput, onAgentStep }) {
    const model = geminiPoolFromEnv();
    const guardedWorker = guardedWorkersEnabled(process.env) ? nativeGuardedWorker(workspace, cwd) : undefined;
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
    const taskSystem = systemFor(cwd, modes, `${TASK_HINT}\n${TRACKING_HINT}`);
    return new Agent({
      model,
      tools: buildRegistry({ cwd, model, permissions, scope: () => `task-${taskId}`, modes, memory: userMemory, skills, agents, mcp, onAgentStep, onOfficeArtifact, guardedWorker }),
      permissions,
      // Rebuilt per model call (like chat) so memory and the mode note stay current while the task runs.
      get system() { return taskSystem(); },
      ctx: { cwd, ask: askUser, showPreview, reviewPlan, onOutput },
      maxSteps: 60,
      onTool: (n, a, s) => onTool(n, a, s),
      onToolStart,
      onToolEnd,
      onText,
      onUsage,
      onDelta,
      onTodos,
    });
  },
  // A missing AiMagic enrollment must never route microphone audio to another provider.
  startVoice({ events, signal }) {
    const identity = nextVoiceIdentity;
    nextVoiceIdentity = undefined;
    if (!identity || identity.validUntil <= Date.now()) return unavailableDesktopLive();
    return startCoatcardLive({ identity, events, signal, baseUrl: process.env.AIMAGIC_BASE_URL });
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
let shuttingDown = false;
rl.on("line", async (line) => {
  if (shuttingDown) return;
  const m = parseLine(line);
  if (!m) return out({ event: "error", data: { message: "bad json" } });
  if (m.method === "voice.identity") {
    if (typeof m.id !== "string" || !m.id.startsWith("m:")) return out({ id: m.id, error: "forbidden" });
    const identity = m.params?.identity;
    if (identity === null) {
      nextVoiceIdentity = undefined;
      await rpc.handle({ method: "voice.stop" });
    } else if (typeof identity?.installationId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(identity.installationId) &&
        typeof identity?.accessToken === "string" && /^[A-Za-z0-9._~-]{16,8192}$/.test(identity.accessToken)) {
      registerSecret(identity.accessToken);
      const appVersion = boundedNativeLiveBuildVersion(identity.appVersion);
      nextVoiceIdentity = {
        installationId: identity.installationId, accessToken: identity.accessToken, validUntil: Date.now() + 45_000,
        ...(appVersion ? { appVersion } : {}),
      };
    } else return out({ id: m.id, error: "invalid voice authorization" });
    return out({ id: m.id, result: { ok: true } });
  }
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
const exitSidecar = createShutdown({
  cleanup: async () => {
    const results = await rpc.shutdown();
    if (results.some(result => result.status === "rejected")) throw new Error("Sidecar cleanup failed");
  },
  exit: code => process.exit(code),
});
function beginShutdown(fatal = false) {
  // Readline's close event arrives after the interface is closed. The line
  // handler already rejects new work, so do not pause an already-closed input.
  shuttingDown = true;
  exitSidecar(fatal);
}
rl.on("close", () => beginShutdown());
process.on("uncaughtException", (error) => {
  try { userError(error); } finally { beginShutdown(true); }
});
process.on("unhandledRejection", (e) => { const u = userError(e); out({ event: "error", data: { message: `${u.title}: ${u.message}`, error: u } }); });
