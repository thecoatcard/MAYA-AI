#!/usr/bin/env -S npx tsx
// Keys: the current folder's .env first, then the one next to the Coatcard install (so it works from any folder).
for (const f of [".env", fileURLToPath(new URL("../../../.env", import.meta.url))]) { try { process.loadEnvFile(f); } catch {} }
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
<<<<<<< HEAD
  describeError, logDetail, Agent, Permissions, ToolRegistry, buildSystemPrompt, loadProjectInstructions, newSessionId, saveSession, loadSession, listSessions, latestSessionId,
  SkillManager, guardConfigDirs, canAlwaysAllow, applyPatch, redactSecrets, CheckpointStore, ModeController, RuleStore, cachedProjectContext, formatProjectContext, loadWorkspaceMode, loadWorkspaceTrust, modeNote, MemoryStore, cliMemoryDir, projectInfo, saveWorkspaceMode, saveWorkspaceTrust, MODE_DESCRIPTIONS, type PermissionMode, type PlanReview, type Answer, type DecisionDetail, type Question, type ToolPreview,
=======
  describeError, logDetail, Agent, Permissions, ToolRegistry, buildSystemPromptBounded, loadProjectInstructions, newSessionId, saveSession, loadSession, listSessions, latestSessionId,
  SkillManager, guardConfigDirs, canAlwaysAllow, applyPatch, redactSecrets, CheckpointStore, ModeController, RuleStore, cachedProjectContext, formatProjectContext, loadWorkspaceMode, modeNote, MemoryStore, cliMemoryDir, projectInfo, saveWorkspaceMode, MODE_DESCRIPTIONS, type PermissionMode, type PlanReview, type Answer, type DecisionDetail, type Question, type ToolPreview,
>>>>>>> ec20a82 (feat(prompt): section-aware overflow and user-visible notice)
} from "@coatcard/core";
import { geminiPoolFromEnv, prewarm } from "@coatcard/models";
import { fsTools } from "@coatcard/tools-fs";
import { officeTools, OFFICE_SKILLS_DIR } from "@coatcard/tools-office";
import { gmailTools } from "@coatcard/tools-gmail";
import { githubTools } from "@coatcard/tools-github";
import { notionTools } from "@coatcard/tools-notion";
import { webTools, webGuidance, webStepSummary } from "@coatcard/tools-web";
import { ALLOW_ALL_CONFIRM_PROMPT, LineReader, PLAN_PROMPT, QUESTION_PROMPT, REVISE_PROMPT, cycleModeSafe, formatPermission, formatPlanReview, formatQuestion, guessScope, isAllowAllConfirmed, modePrompt, nextTheme, parseAnswer, parseModeArg, parsePermissionInput, parsePlanChoice } from "./prompt.js";
import { printPreview } from "./preview.js";
import { makeAskUserTool, makeDecideTool, makeExitPlanModeTool, makeSpawnAgentTool, makeMemoryTools, makeSkillTools, DECISION_GUIDANCE, MEMORY_GUIDANCE } from "@coatcard/tools-agent";
import { invokeSkill, skillsCommand } from "./skillsCmd.js";
import { McpManager } from "@coatcard/mcp";
import { mcpCommand } from "./mcpCmd.js";
import { AgentManager, generateAgentDraft, imagePart, type ImagePart } from "@coatcard/core";
import { makeAgentTools, makeCreateAgentTool } from "@coatcard/tools-agent";
import { agentsCommand, invokeAgent, toolInfosOf } from "./agentsCmd.js";
import { autoIndex, closeWorkspaces, ragTools } from "@coatcard/rag";
import { cachedScanCommands, expandCommand, expandMentions, noteRecentFile, parseSlash, suggestCommands, suggestMentions } from "@coatcard/tools-fs";
import { CompletionUI, type MenuItem } from "./complete.js";

const friendlyError = (e: unknown) => { if (process.env.COATCARD_DEBUG) console.error(logDetail(e)); const u = describeError(e); return `${u.title}: ${u.message}${u.hint ? `
${u.hint}` : ""}`; };
const aimagicToken = (process.env.AIMAGIC_TOKEN ?? "").trim();
if (!aimagicToken) {
  console.error("Set AIMAGIC_TOKEN=<jwt> (sign in via POST https://aimagicbackend.onrender.com/auth/login + /auth/verify).");
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const reader = new LineReader(rl);
let busy = false;
let askCtrl: AbortController | undefined;

const ESC = String.fromCharCode(27);
const dim = (t: string) => `${ESC}[2m${t}${ESC}[0m`;
const oneLine = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ");
const clip = (t: string, max: number) => (t.length > max ? t.slice(0, max - 3) + "..." : t);
/** Compact one-line view of tool args: key=value pairs, long values truncated. */
const brief = (args: unknown, max = 100): string =>
  !args || typeof args !== "object"
    ? ""
    : clip(Object.entries(args as Record<string, unknown>).map(([k, v]) => `${k}=${oneLine(v)}`).join(" "), max);

// Permission mode: per workspace (settings.json); allow-all is never loaded from disk, every start begins without it.
const modes = new ModeController(loadWorkspaceMode(process.cwd()));
modes.subscribe((m, reason) => { if (reason !== "startup") saveWorkspaceMode(process.cwd(), m); });
const permissions = new Permissions(async (tool, args, preview, info): Promise<DecisionDetail> => {
  // Typed-ahead keystrokes must never answer a prompt. Closed stdin, Ctrl+C or any failure means deny.
  if (process.stdin.isTTY) reader.discard();
  const ctrl = (askCtrl = new AbortController());
  try {
    if (preview) await printPreview(process.cwd(), preview);
    { let n: string | undefined; try { n = tool.approvalNote?.(args, { cwd: process.cwd() }); } catch { /* no note */ } if (n) console.log(redactSecrets(n)); }
    const opts = { revise: !!preview, themes: !!preview && !!tool.editable?.includes("theme"), prefix: info?.prefix };
    let patch: Record<string, unknown> = {};
    for (;;) {
      const a = await reader.read(formatPermission(tool, args, canAlwaysAllow(tool) && info?.risk !== "destructive" && info?.risk !== "external", opts), ctrl.signal);
      if (a === null) { console.log(dim("  (no answer: denied)")); return { decision: "deny" }; }
      const d = parsePermissionInput(a, { ...opts, prefix: !!opts.prefix });
      if (d === "theme") {
        // Same mechanism as the desktop card: patch the pending call's args and re-render deterministically (no model call).
        const cur = (applyPatch(tool, args, patch) as any).args ?? args;
        patch = { ...patch, theme: nextTheme(cur?.theme, cur?.format) };
        delete patch.accent;
        const ap = applyPatch(tool, args, patch);
        const pv: ToolPreview | undefined = ap.ok ? await tool.preview?.(ap.args, { cwd: process.cwd() }) : undefined;
        if (!ap.ok || !pv) { console.log(dim(`  (cannot re-theme: ${ap.ok ? "no preview" : ap.error})`)); continue; }
        console.log(dim(`  theme: ${(patch as any).theme}${ap.args.format === "plain" ? " (plain-text email: theme has no visible effect)" : ""}`));
        await printPreview(process.cwd(), pv);
        continue;
      }
      if (d === "revise") {
        const f = await reader.read(REVISE_PROMPT, ctrl.signal);
        if (f === null) { console.log(dim("  (no answer: denied)")); return { decision: "deny" }; }
        const text = f.trim().slice(0, 2000);
        if (!text) { console.log(dim("  (nothing to change: back to the approval)")); continue; }
        console.log(dim("  revision requested: the model will rework the email and ask again"));
        return { decision: "revise", feedback: { text, scope: guessScope(text) } };
      }
      return { decision: d, ...(d === "allow-prefix" && info?.prefix ? { prefix: info.prefix } : {}), ...(d !== "deny" && Object.keys(patch).length ? { patch } : {}) };
    }
  } catch {
    return { decision: "deny" };
  } finally {
    if (askCtrl === ctrl) askCtrl = undefined;
  }
}, ["read"], { modes, rules: new RuleStore(process.cwd()), cwd: process.cwd(), trustedWorkspace: loadWorkspaceTrust(process.cwd()) });
if (!permissions.trustedWorkspace && loadProjectInstructions(process.cwd())) permissions.markTainted("project_instructions");
permissions.subscribeTaint((tainted, reasons) => {
  if (tainted) console.log(dim(`  protected: ${reasons.join(", ") || "untrusted content"}`));
});

/** exit_plan_mode: show the plan, numbered choices; revise asks for feedback. Closed stdin / Ctrl+C => reject. */
async function reviewPlan(plan: string): Promise<PlanReview> {
  if (process.stdin.isTTY) reader.discard();
  const ctrl = (askCtrl = new AbortController());
  try {
    console.log(formatPlanReview(plan));
    for (;;) {
      const line = await reader.read(PLAN_PROMPT, ctrl.signal);
      if (line === null) { console.log(dim("  (no answer: rejected)")); return { decision: "reject" }; }
      const c = parsePlanChoice(line);
      if (c.kind === "invalid") { console.log(dim("  Type 1, 2, 3 or 4.")); continue; }
      if (c.kind === "decision") {
        if (c.decision === "reject") {
          const f = await reader.read("  what should change (optional)> ", ctrl.signal);
          return { decision: "reject", ...(f?.trim() ? { feedback: f.trim().slice(0, 2000) } : {}) };
        }
        return { decision: c.decision };
      }
      const f = await reader.read("  what should change> ", ctrl.signal);
      if (f === null) return { decision: "reject" };
      if (!f.trim()) { console.log(dim("  (nothing to change: back to the choices)")); continue; }
      return { decision: "revise", feedback: f.trim().slice(0, 2000) };
    }
  } catch {
    return { decision: "reject" };
  } finally {
    if (askCtrl === ctrl) askCtrl = undefined;
  }
}

/** ask_user: print the question, read answers from the same LineReader (never concurrently with a permission prompt), re-prompt on bad input. Closed stdin or Ctrl+C => cancelled. */
async function askUser(q: Question, signal?: AbortSignal): Promise<Answer> {
  if (process.stdin.isTTY) reader.discard();
  const ctrl = (askCtrl = new AbortController());
  const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    console.log(formatQuestion(q));
    for (;;) {
      const line = await reader.read(QUESTION_PROMPT, sig);
      if (line === null) { console.log(dim("  (no answer: skipped)")); return { cancelled: true }; }
      const r = parseAnswer(q, line);
      if (r.kind === "skip") return { cancelled: true };
      if (r.kind === "answer") return r.answer;
      console.log(dim(`  ${r.message}`));
    }
  } catch {
    return { cancelled: true };
  } finally {
    if (askCtrl === ctrl) askCtrl = undefined;
  }
}

// Fallbacks are shown dimly; only slot ids (model#keyNumber) are ever printed, never key values.
const model = geminiPoolFromEnv(process.env, { onFallback: (id, kind, err) => console.log(dim(`  ~ ${id}: ${kind}${err ? ` (${redactSecrets(String((err as any)?.message ?? err)).replace(/\s+/g, " ").slice(0, 120)})` : ""}, trying next`)) });
prewarm();
const cwd = process.cwd();
const ragOff = /^(off|0|false|no)$/i.test(process.env.COATCARD_RAG ?? "on");
let sessionId = newSessionId();
const memory = new MemoryStore(cliMemoryDir());
const skills = new SkillManager({ builtinDir: OFFICE_SKILLS_DIR });
const mcp = new McpManager({ cwd });
mcp.installExitHook(); // last resort: kill MCP server process trees on any exit
const agents = new AgentManager();
const registry = new ToolRegistry([
  ...guardConfigDirs([
    ...makeMemoryTools(memory),
    ...fsTools, ...officeTools, ...gmailTools(), ...githubTools(), ...notionTools(), ...webTools(), makeDecideTool(), makeAskUserTool(),
    ...(ragOff ? [] : ragTools({ scope: () => sessionId })),
  ]),
  ...makeSkillTools(skills),
  ...makeAgentTools(agents),
]);
registry.add(makeExitPlanModeTool({ modes }));
registry.add(makeCreateAgentTool({ agents, modes, tools: () => registry.list().map((t) => ({ name: t.name, risk: t.risk, description: t.description })) }));
mcp.bind(registry); // mcp__<server>__<tool> (external by default unless the user marked a tool read-only)
{ const skipped = mcp.list().filter((x) => x.status === "needs-approval").map((x) => x.name); if (skipped.length) console.error(dim(`  MCP: project server(s) not started until you review them (/mcp trust <server>): ${skipped.join(", ")}`)); void mcp.warmup(); } // approved servers without a tool cache start once in the background
registry.add(makeSpawnAgentTool({ model, registry, permissions, cwd, agents, skills, onStep: (e) => console.log(dim(`    [${e.agent}] . ${e.tool} ${brief(e.args)}${e.status === "run" ? "" : ` (${e.status})`}`)) }));
const checkpoints = new CheckpointStore(cwd);
// @ mentions: expanded by the shared core module (same code the desktop sidecar uses); one dim line per attachment.
/** Image files named with @pic.png (checked by magic bytes, <=5 MB, <=4) ride along with the next agent.send; the CLI has no clipboard paste. */
let pendingImages: ImagePart[] = [];
async function withMentions(text: string): Promise<string> {
  const all = agents.list(cwd);
  const r = await expandMentions(text, { cwd, agents: all.filter((a) => a.status === "enabled").map((a) => a.name), disabledAgents: all.filter((a) => a.status === "disabled").map((a) => a.name), onRead: (_a, rel) => noteRecentFile(cwd, rel) });
  for (const m of r.mentions) {
    if (m.status !== "attached") continue;
    if (m.kind === "agent") console.log(dim(`  agent: @agent-${m.path} (delegates via spawn_agent)`));
    else {
      permissions.markTainted("mention");
      console.log(dim(`  attached: ${m.path}${m.range ? `#L${m.range.start}-${m.range.end}` : ""} (${m.kind === "dir" ? "listing" : `${(m.bytes / 1024).toFixed(1)} KB`}${m.truncated ? ", truncated" : ""})`));
    }
  }
  for (const w of r.warnings) console.log(dim(`  ! ${w}`));
  pendingImages = r.images.map(imagePart);
  if (pendingImages.length) permissions.markTainted("image");
  return r.text;
}
/** /<skill> args or /<custom command> args -> the prompt to send (never executes anything; "!cmd" lines are left for the model to run through bash). */
async function userCommandPrompt(line: string): Promise<string | undefined> {
  const p = parseSlash(line);
  if (!p) return undefined;
  const s = skills.get(cwd, p.name);
  if (s && s.status === "enabled") { const r = invokeSkill(`${p.name} ${p.args}`, skills, cwd); if (!r.send) { console.log(dim(`  ${r.error}`)); return ""; } return r.send; }
  const c = cachedScanCommands({ cwd }).commands.find((x) => x.name === p.name);
  if (!c) return undefined;
  const all = agents.list(cwd);
  const r = await expandCommand(c, p.args, { cwd, agents: all.filter((a) => a.status === "enabled").map((a) => a.name), disabledAgents: all.filter((a) => a.status === "disabled").map((a) => a.name), onRead: (_a, rel) => noteRecentFile(cwd, rel) });
  for (const m of r.mentions) if (m.status === "attached" && m.kind !== "agent") console.log(dim(`  attached: ${m.path} (${(m.bytes / 1024).toFixed(1)} KB)`));
  if (r.shellCommands.length) console.log(dim(`  /${c.name}: ${r.shellCommands.length} shell command(s) not run here; the model runs them through bash (normal permission prompts)`));
  for (const w of r.warnings) console.log(dim(`  ! ${w}`));
  return r.prompt;
}
const helpExtra = (): string => {
  const cmds = cachedScanCommands({ cwd }).commands;
  return [
    "  @path       attach a file (@src/a.ts, @src/a.ts#L10-20, @dir/, @\"with spaces\") or @agent-name to delegate; Tab/arrows complete",
    ...(cmds.length ? ["  custom commands (.coatcard/commands):", ...cmds.map((c) => `  /${c.name}${c.argumentHint ? " " + c.argumentHint : ""}  ${dim(c.description)}`)] : []),
  ].join("\n");
};
const completer = process.stdin.isTTY && process.stdout.isTTY
  ? new CompletionUI(rl as any, process.stdout, async (kind, q): Promise<MenuItem[]> => {
      if (kind === "command") {
        const sk = skills.list(cwd).filter((s) => s.status === "enabled" && s.userInvocable).map((s) => ({ name: s.name, description: s.description }));
        const ag = agents.enabled(cwd).map((a) => ({ name: a.name, description: a.description }));
        return suggestCommands({ cwd, query: q, surface: "cli", limit: 30, skills: sk, agents: ag }).items.map((i) => ({ label: `/${i.kind === "agent" ? "agent " : ""}${i.name}${i.argumentHint ? " " + i.argumentHint : ""}`, insertText: i.insertText, detail: i.description, kind: i.kind }));
      }
      const ag = agents.enabled(cwd).map((a) => ({ name: a.name, description: a.description }));
      return (await suggestMentions({ cwd, query: q, limit: 30, agents: ag })).items.map((i) => ({ label: i.label, insertText: i.insertText, ...(i.kind === "agent" ? { detail: i.detail } : {}), kind: i.kind }));
    })
  : undefined;
await projectInfo(cwd).catch(() => {});

let streamed = false;
const endStream = () => {
  if (streamed) { process.stdout.write("\n"); streamed = false; }
};
const todoLine = (x: { status: string; content: string }) => `  [${x.status === "completed" ? "x" : x.status === "in_progress" ? "~" : " "}] ${x.content}`;

let lastDroppedKey = "";
const agent = new Agent({
  model,
  tools: registry,
  permissions,
  // Rebuilt per model call: stable prefix first, project context + mode note in the dynamic tail.
  get system() {
    const toolNames = registry.list().map((t) => t.name);
    const hasWeb = toolNames.some((n) => n.startsWith("web_"));
    const hasComposio = toolNames.some((n) => n.startsWith("composio_"));
    const { system, dropped } = buildSystemPromptBounded({ cwd, modeNote: modeNote(modes.get(), { hasComposio }), toolNames, guidance: [DECISION_GUIDANCE, MEMORY_GUIDANCE], dynamic: [loadProjectInstructions(cwd, { trusted: permissions.trustedWorkspace }), cachedProjectContext(cwd), memory.promptBlock(), skills.catalogue(cwd), agents.catalogue(cwd), hasWeb ? webGuidance() : undefined] });
    const key = dropped.join("|");
    if (dropped.length > 0 && key !== lastDroppedKey) {
      lastDroppedKey = key;
      console.log(dim(`  [notice] System prompt exceeded limit; dropped/truncated: ${dropped.join(", ")}`));
    }
    return system;
  },
  checkpoints,
  ctx: { cwd, ask: (q) => askUser(q), showPreview: (p) => { void printPreview(cwd, p); }, reviewPlan },
  onDelta: (d) => {
    if (d.type === "reset") {
      console.log(dim("\n  [reply restarted on another model]"));
      streamed = false;
    } else {
      process.stdout.write(streamed ? d.text : `\n${d.text}`);
      streamed = true;
    }
  },
  onTool: (n, a, s) => {
    endStream();
    console.log(dim(`  . ${n} ${webStepSummary(n, a) ?? brief(a)}${s === "run" ? "" : ` (${s})`}`));
  },
  onTodos: (t) => console.log(t.map(todoLine).join("\n")),
  onToolEnd: (n, _a, info) => { if (info.approvedBy && info.approvedBy !== "user") console.log(dim(`    auto-approved (${info.approvedBy})`)); },
});

// Background codebase index: one dim line when it starts, one when it finishes (no progress spam).
let ragHandle: ReturnType<typeof autoIndex> | undefined;
if (ragOff) console.log(dim("  codebase search: off (COATCARD_RAG=off)"));
else {
  try {
    ragHandle = autoIndex(cwd);
    const st = ragHandle.status();
    if (st.error && !st.running) console.log(dim(`  codebase search: not indexing (${redactSecrets(st.error).slice(0, 120)})`));
    else {
      console.log(dim("  codebase index: building in the background (search_codebase)"));
      void ragHandle.done.then((r) => {
        if (closing) return;
        const issue = r.refused ?? (r.cancelled ? "indexing cancelled" : r.embedError);
        const coverage = `${r.filesTotal} files, ${r.chunks} chunks${r.embedded < r.chunks ? " (keyword-only for some)" : ""}`;
        const line = issue
          ? dim(`  codebase index ${r.chunks ? `incomplete (${coverage})` : "unavailable"}: ${redactSecrets(issue).replace(/\s+/g, " ").slice(0, 120)}`)
          : dim(`  codebase index ready: ${coverage}`);
        if (busy) console.log(line);
        else { process.stdout.write(`${ESC}[2K${String.fromCharCode(13)}${line}\n`); rl.prompt(true); }
      });
    }
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 120);
    console.log(dim(`  codebase index unavailable: ${message}`));
  }
}
let closing = false;
let interrupts = 0;
/** Ctrl+C: cancel the running request / pending prompt (a second press during one force-quits); at an idle prompt, exit. */
const onSigint = () => {
  if (busy) {
    if (++interrupts > 1) { console.error("\nForce quit."); process.exit(130); }
    console.log(dim("\n  cancelling... (Ctrl+C again to force quit)"));
    askCtrl?.abort();
    agent.abort();
  } else {
    rl.close();
  }
};
rl.on("SIGINT", onSigint); // raw-mode terminals deliver Ctrl+C as a keypress, not a signal
process.on("SIGINT", onSigint); // piped / non-TTY

const HELP = [
  "  /help       this list",
  "  /resume     continue the latest session in this folder (/resume <id> for a specific one)",
  "  /sessions   list saved sessions",
  "  /todos      show the current task list",
  "  /clear      start a fresh session",
  "  /mode [m]   permission mode: manual | auto-edit | allow-all | plan (no argument cycles; Shift+Tab cycles too)",
  "  /undo       restore the files changed by the latest turn (asks first)",
  "  /checkpoints list the saved checkpoints",
  "  /project    show the project context the model sees (/project refresh to recompute)",
  "  /memory     list saved memories; /memory add <text>; /memory forget <id|text>",
  "  /skills     list skills; /skills show|enable|disable <name>; /skills rescan (project skills start disabled)",
  "  /skill <name> [task]  run a skill for this request",
  "  /mcp        list MCP servers; /mcp show|tools|enable|disable|trust|restart <server>; /mcp readonly <server> <tool> (project servers start disabled until you trust them)",
  "  /agents     list custom agents; /agents show|enable|disable <name>; /agents new (AI-drafted); /agents rescan (project agents start disabled)",
  "  /agent <name> <task>  run a custom agent on a task (via spawn_agent)",
  "  /<skill> [task]  run an enabled skill; /<name> [args] runs a custom command",
  "  /exit       quit",
].join("\n");

async function slash(line: string): Promise<boolean> {
  const [cmd, arg] = line.split(/\s+/, 2);
  switch (cmd) {
    case "/help":
      console.log(HELP + "\n" + helpExtra());
      return true;
    case "/clear":
      agent.history.length = 0;
      agent.todos = [];
      agent.restoreTainted(false, []);
      if (!permissions.trustedWorkspace && loadProjectInstructions(cwd)) permissions.markTainted("project_instructions");
      sessionId = newSessionId();
      console.log(dim("  new session"));
      return true;
    case "/trust": {
      const next = arg === "on" || arg === "true" ? true : arg === "off" || arg === "false" ? false : !permissions.trustedWorkspace;
      saveWorkspaceTrust(cwd, next);
      permissions.setTrustedWorkspace(next);
      console.log(dim(`  workspace trust: ${next ? "trusted" : "untrusted"}`));
      return true;
    }
    case "/mode": {
      const want = parseModeArg(arg);
      if (!want) { console.log(dim("  usage: /mode [manual|auto-edit|allow-all|plan]")); return true; }
      const m: PermissionMode = want === "cycle" ? cycleModeSafe(modes.get()) : want;
      if (m === "allow-all" && modes.get() !== "allow-all") {
        console.log(dim(`  ${MODE_DESCRIPTIONS["allow-all"]}`));
        const ok = await reader.read(ALLOW_ALL_CONFIRM_PROMPT);
        if (!isAllowAllConfirmed(ok)) { console.log(dim("  not confirmed: mode unchanged")); return true; }
      }
      modes.set(m, "user");
      console.log(dim(`  mode: ${m}${m === "allow-all" ? " (this session only)" : ""}. ${MODE_DESCRIPTIONS[m]}`));
      return true;
    }
    case "/checkpoints": {
      const l = await checkpoints.list();
      console.log(l.length ? l.slice(0, 15).map((c) => `  ${c.id}  ${dim(`${c.files} files`)}  ${c.label}`).join("\n") : dim("  no checkpoints"));
      return true;
    }
    case "/undo": {
      const c = (await checkpoints.list())[0];
      if (!c) { console.log(dim("  nothing to undo")); return true; }
      console.log(`  Restore ${c.files} file(s) to how they were before: "${c.label}"\n${c.paths.slice(0, 15).map((p) => `    ${p}`).join("\n")}`);
      const a = await reader.read("  restore? (y/N): ");
      if (a?.trim().toLowerCase() !== "y") { console.log(dim("  cancelled")); return true; }
      try { console.log(dim(`  restored: ${(await checkpoints.restore(c.id)).join(", ")}`)); }
      catch (e) { console.log(friendlyError(e)); }
      return true;
    }
    case "/project": {
      const info = await projectInfo(cwd, { refresh: arg === "refresh" });
      console.log(formatProjectContext(info));
      return true;
    }
    case "/memory": {
      const rest = line.replace(/^\/memory\s*/, "");
      const m = /^(add|forget)\s+([\s\S]+)$/.exec(rest);
      try {
        if (m?.[1] === "add") { const r = memory.add({ text: m[2], source: "user" }); console.log(dim(`  ${r.duplicate ? "already saved" : "saved"} (${r.entry.id})`)); }
        else if (m?.[1] === "forget") { const g = memory.forget(m[2]); console.log(dim(g.length ? `  forgot ${g.length}` : "  no match")); }
        else { const l = memory.list(); console.log(l.length ? l.map((e) => `  ${e.id}  ${dim(e.source)}  ${e.text}`).join("\n") : dim("  no memories (use /memory add <text>)")); }
      } catch (e) { console.log(friendlyError(e)); }
      return true;
    }
    case "/mcp": {
      const rest = line.replace(/^\/mcp\s*/, "");
      for (const l of await mcpCommand(rest, { mgr: mcp, cwd, confirm: async (q) => (await reader.read(q))?.trim().toLowerCase() === "y" })) console.log(l.startsWith("  ") ? l : dim(l));
      return true;
    }
    case "/skills": {
      const rest = line.replace(/^\/skills\s*/, "");
      for (const l of await skillsCommand(rest, { mgr: skills, cwd, confirm: async (q) => (await reader.read(q))?.trim().toLowerCase() === "y" })) console.log(l.startsWith("  ") ? l : dim(l));
      return true;
    }
    case "/agents": {
      const rest = line.replace(/^\/agents\s*/, "");
      const io = { mgr: agents, cwd, confirm: async (q: string) => (await reader.read(q))?.trim().toLowerCase() === "y", prompt: (q: string) => reader.read(q), generate: (description: string) => generateAgentDraft({ model, description, tools: toolInfosOf(registry) }) };
      for (const l of await agentsCommand(rest, io)) console.log(l.startsWith("  ") ? l : dim(l));
      return true;
    }
    case "/agent": {
      const r = invokeAgent(line.replace(/^\/agent\s*/, ""), agents, cwd);
      if (!r.send) { console.log(dim(`  ${r.error}`)); return true; }
      busy = true;
      interrupts = 0;
      try { await agent.send(r.send); }
      catch (e) { endStream(); console.error(friendlyError(e)); }
      finally { busy = false; endStream(); await saveSession(cwd, sessionId, agent.history, agent.tainted ? { tainted: true, taintReasons: agent.taintReasons } : undefined).catch(() => {}); }
      return true;
    }
    case "/skill": {
      const r = invokeSkill(line.replace(/^\/skill\s*/, ""), skills, cwd);
      if (!r.send) { console.log(dim(`  ${r.error}`)); return true; }
      busy = true;
      interrupts = 0;
      try { await agent.send(r.send); }
      catch (e) { endStream(); console.error(friendlyError(e)); }
      finally { busy = false; endStream(); await saveSession(cwd, sessionId, agent.history, agent.tainted ? { tainted: true, taintReasons: agent.taintReasons } : undefined).catch(() => {}); }
      return true;
    }
    case "/todos":
      console.log(agent.todos.length ? agent.todos.map(todoLine).join("\n") : dim("  no todos"));
      return true;
    case "/sessions": {
      const l = await listSessions(cwd);
      console.log(l.length ? l.map((s) => `  ${s.id}  ${dim(`${s.messages} msgs`)}  ${s.title}`).join("\n") : dim("  no saved sessions"));
      return true;
    }
    case "/resume": {
      const id = arg ?? (await latestSessionId(cwd));
      if (!id) { console.log(dim("  nothing to resume")); return true; }
      try {
        const s = await loadSession(cwd, id);
        agent.history.splice(0, agent.history.length, ...s.history);
        agent.restoreTainted(!!s.tainted, s.taintReasons);
        sessionId = s.id;
        console.log(dim(`  resumed ${s.id} (${s.history.length} messages)`));
      } catch (e) {
        console.log(friendlyError(e));
      }
      return true;
    }
  }
  return false;
}

// Shift+Tab cycles manual -> auto-edit -> plan at an idle prompt (allow-all needs the typed /mode allow-all confirmation).
if (process.stdin.isTTY) {
  process.stdin.on("keypress", (_s, key) => {
    if (busy || !key || key.name !== "tab" || !key.shift) return;
    const m = cycleModeSafe(modes.get());
    modes.set(m, "user");
    rl.setPrompt(modePrompt(m, ""));
    process.stdout.write(`${ESC}[2K${String.fromCharCode(13)}${dim(`  mode: ${m}`)}\n`);
    rl.prompt(true);
  });
}
console.log("Maya AI - type a request, /help for commands, /mode to change permissions, /exit to quit.");
if (modes.get() !== "manual") console.log(dim(`  mode: ${modes.get()} (saved for this folder; /mode manual to reset)`));
if (permissions.isTainted()) console.log(dim(`  protected: ${permissions.getTaintReasons().join(", ") || "untrusted content"}`));
for (;;) {
  completer?.setEnabled(true);
  const raw = await reader.read(modePrompt(modes.get()));
  completer?.setEnabled(false);
  if (raw === null) break; // stdin closed (EOF / piped input ended)
  const line = raw.trim();
  if (!line) continue;
  if (line === "/exit") break;
  let toSend: string;
  if (line.startsWith("/")) {
    if (await slash(line)) continue;
    const up = await userCommandPrompt(line);
    if (up === "") continue;
    if (up === undefined) {
      console.log(dim(`  unknown command ${line.split(/\s+/)[0]} (try /help)`));
      continue;
    }
    toSend = up;
  } else toSend = await withMentions(line);
  busy = true;
  interrupts = 0;
  try {
    const imgs = pendingImages; pendingImages = [];
    await agent.send(toSend, imgs.length ? { images: imgs } : undefined);
  } catch (e) {
    endStream();
    console.error(friendlyError(e));
  } finally {
    busy = false;
    endStream();
    await saveSession(cwd, sessionId, agent.history, agent.tainted ? { tainted: true, taintReasons: agent.taintReasons } : undefined).catch(() => {});
  }
}
closing = true;
ragHandle?.stop();
await mcp.dispose().catch(() => {}); // closes MCP servers and kills their process trees
await closeWorkspaces().catch(() => {});
rl.close();
