// Node sidecar: newline-delimited JSON-RPC over stdio. Owns all secrets.
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { Agent, registerSecret, MemoryStore, Permissions, RuleStore, SkillManager, AgentManager, desktopMemoryDir, buildSystemPrompt, cachedProjectContext, loadProjectInstructions, modeNote, type ModeController } from "@coatcard/core";
import { geminiPoolFromEnv, prewarm } from "@coatcard/models";
import { redactSecrets } from "@coatcard/tools-fs";
import { DECISION_GUIDANCE, MEMORY_GUIDANCE } from "@coatcard/tools-agent";
import * as ragApi from "@coatcard/rag";
import { Rpc, parseLine, userError, type Deps } from "./rpc.js";
import { buildRegistry } from "./registry.js";
import { toolInfos } from "./agents.js";
import { McpManager } from "@coatcard/mcp";
import { realProbes } from "./probes.js";
import { webGuidance } from "@coatcard/tools-web";
import { outputRedactionEnv } from "./outputRedact.js";
import { diskSessionStore } from "./sessions.js";
import { Workspace, defaultStateFile } from "./workspace.js";
import type { SpeechAudio } from "@coatcard/voice";
import { unavailableDesktopLive, withVoiceTransport } from "../shared/liveAvailability.js";
import { startCoatcardLive, type CoatcardLiveIdentity } from "./liveGateway.js";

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
  buildSystemPrompt({ cwd, persona: "a careful, concise voice-first software and office assistant", guidance: [DECISION_GUIDANCE, MEMORY_GUIDANCE], dynamic: [loadProjectInstructions(cwd), cachedProjectContext(cwd), modeNote(modes.get()), userMemory.promptBlock(), skills.catalogue(cwd), agents.catalogue(cwd), webGuidance(), extra] });

const TASK_HINT = "You are running as an autonomous background task: work independently, use todo_write for multi-step work, and finish with a concise report of what you did and where any files are.";

const scope = () => rpc.sessionId;
const userMemory = new MemoryStore(desktopMemoryDir());
const skills = new SkillManager();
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
  makeAgent({ ask, askUser, showPreview, cwd, modes, reviewPlan, checkpoints, onText, onDelta, onTool, onToolStart, onToolEnd, onThought, onUsage, onTodos, onOutput, thinking, onAgentStep }) {
    const model = geminiPoolFromEnv();
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
    const base = systemFor(cwd, modes);
    return new Agent({
      model,
      tools: buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp, onAgentStep }),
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
  makeTaskAgent({ taskId, ask, askUser, showPreview, reviewPlan, cwd, modes, checkpoints, onTool, onToolStart, onToolEnd, onText, onDelta, onTodos, onOutput, onAgentStep }) {
    const model = geminiPoolFromEnv();
    const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
    const taskSystem = systemFor(cwd, modes, TASK_HINT);
    return new Agent({
      model,
      tools: buildRegistry({ cwd, model, permissions, scope: () => `task-${taskId}`, modes, memory: userMemory, skills, agents, mcp, onAgentStep }),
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
  startVoice({ ask, askUser, events, cwd, modes, signal, transport }) {
    const identity = nextVoiceIdentity;
    nextVoiceIdentity = undefined;
    return withVoiceTransport<import("./rpc.js").VoiceSessionLike>(transport, {
      native: async () => {
        if (!identity || identity.validUntil <= Date.now()) return unavailableDesktopLive();
        return startCoatcardLive({ identity, events, signal, baseUrl: process.env.AIMAGIC_BASE_URL });
      },
      direct: async () => {
        const { LiveSession, liveOptionsFromEnv } = await import("@coatcard/voice");
        const model = geminiPoolFromEnv();
        // The published Direct branch keeps its existing permission checks and registry.
        const permissions = new Permissions(ask as any, ["read"], { modes, rules: new RuleStore(cwd), cwd });
        return LiveSession.start({
          ...liveOptionsFromEnv(),
          system: systemFor(cwd, modes)(),
          tools: buildRegistry({ cwd, model, permissions, scope, modes, memory: userMemory, skills, agents, mcp }),
          permissions,
          ctx: { cwd, ask: askUser },
          events,
        });
      },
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
  if (m.method === "voice.identity") {
    if (typeof m.id !== "string" || !m.id.startsWith("m:")) return out({ id: m.id, error: "forbidden" });
    const identity = m.params?.identity;
    if (identity === null) {
      nextVoiceIdentity = undefined;
      await rpc.handle({ method: "voice.stop" });
    } else if (typeof identity?.installationId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(identity.installationId) &&
        typeof identity?.accessToken === "string" && /^[A-Za-z0-9._~-]{16,8192}$/.test(identity.accessToken)) {
      registerSecret(identity.accessToken);
      nextVoiceIdentity = { installationId: identity.installationId, accessToken: identity.accessToken, validUntil: Date.now() + 45_000 };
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
rl.on("close", () => {
  // Give session writes and databases a moment to close cleanly before exiting.
  void rpc.shutdown().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
});
process.on("uncaughtException", (e) => { const u = userError(e); out({ event: "error", data: { message: `${u.title}: ${u.message}`, error: u } }); });
process.on("unhandledRejection", (e) => { const u = userError(e); out({ event: "error", data: { message: `${u.title}: ${u.message}`, error: u } }); });
