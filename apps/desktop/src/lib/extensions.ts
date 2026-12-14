/** Extensions page (skills.*, mcp.*, agents.* RPC): types and pure helpers. Unit tested in extensions.test.ts. */

export type Tone = "ok" | "warn" | "bad" | "dim" | "accent";
export interface Chip { label: string; tone: Tone; title?: string }

/* ---------------- skills ---------------- */

export type SkillStatus = "enabled" | "disabled" | "shadowed" | "broken";
export interface SkillInfo {
  name: string; description: string; whenToUse?: string;
  source: "project" | "project-claude" | "user" | "user-claude" | "builtin"; scope: "project" | "user" | "builtin";
  dir?: string; file?: string; sizeBytes?: number; sha256: string;
  status: SkillStatus; reason?: string; changed?: boolean; overridesBuiltin?: boolean; shadowedBy?: string;
  modelInvocable?: boolean; userInvocable?: boolean; warnings?: string[]; unsupported?: string[]; flags?: string[];
}
export interface SkillDetail extends SkillInfo { body: string; files: { path: string; size: number }[] }
export interface SkillsList { skills: SkillInfo[]; warnings: string[]; roots: { source: string; dir: string }[] }

export const SKILL_STATUS_TONE: Record<SkillStatus, Tone> = { enabled: "ok", disabled: "dim", shadowed: "warn", broken: "bad" };
const FLAG_WARN: Record<string, { label: string; title: string }> = {
  "has-scripts": { label: "Has scripts", title: "This skill ships scripts. They can only run through the terminal tool, with your approval." },
  "mentions-network": { label: "Mentions network", title: "The skill text mentions network access (URLs, curl, fetch...)." },
  "uses-claude-features": { label: "Claude-only features", title: "Uses features this app ignores (hooks, allowed-tools, forked context)." },
};

/** Scope chips: project / user, plus "compat" for skills read from a .claude folder. */
export function skillScopeChips(s: Pick<SkillInfo, "scope" | "source" | "flags">): Chip[] {
  const out: Chip[] = [{ label: s.scope, tone: s.scope === "project" ? "accent" : "dim" }];
  if (/claude/.test(s.source) || s.flags?.includes("compat-source")) out.push({ label: "compat", tone: "dim", title: "Read-only skill from a .claude folder" });
  return out;
}

/** Warning chips: risky flags, built-in override, and "changed since approved". */
export function skillWarningChips(s: Pick<SkillInfo, "flags" | "changed" | "overridesBuiltin">): Chip[] {
  const out: Chip[] = [];
  if (s.overridesBuiltin) out.push({ label: "Overrides built-in", tone: "warn", title: "This skill shares a name with a built-in skill and requires review and SHA-256 pinning." });
  if (s.changed) out.push({ label: "Changed since approved", tone: "warn", title: "SKILL.md changed after you approved it, so it is off until you review it again." });
  for (const f of s.flags ?? []) { const w = FLAG_WARN[f]; if (w) out.push({ label: w.label, tone: "warn", title: w.title }); }
  return out;
}

/** Skills read from Claude Code folders (.claude/skills): off by default and reviewed like project skills. */
export const isClaudeFolderSkill = (s: Pick<SkillInfo, "source">) => s.source === "user-claude" || s.source === "project-claude";
/** Enabling a project skill, a Claude Code folder skill, or a built-in override requires the review drawer (and the reviewed sha256); other skills toggle directly. */
export const skillNeedsReview = (s: Pick<SkillInfo, "scope" | "status"> & Partial<Pick<SkillInfo, "source" | "overridesBuiltin">>) => (s.scope === "project" || isClaudeFolderSkill({ source: s.source ?? "" } as Pick<SkillInfo, "source">) || !!s.overridesBuiltin) && s.status !== "enabled";
/** Main list and the separate "From Claude Code folders" group. */
export function splitSkillGroups(list: SkillInfo[]): { main: SkillInfo[]; claude: SkillInfo[] } {
  return { main: list.filter((s) => !isClaudeFolderSkill(s)), claude: list.filter(isClaudeFolderSkill) };
}
export const skillCanToggle = (s: Pick<SkillInfo, "status">) => s.status === "enabled" || s.status === "disabled";

export function matchesQuery(q: string, ...fields: (string | undefined)[]): boolean {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return fields.some((f) => !!f && f.toLowerCase().includes(t));
}
export const filterSkills = (list: SkillInfo[], q: string) => list.filter((s) => matchesQuery(q, s.name, s.description, s.whenToUse));

/* ---------------- MCP ---------------- */

export type McpStatus = "disabled" | "needs-approval" | "connecting" | "ready" | "error" | "stopped";
export interface McpKv { name: string; value: string }
export interface McpEntry { type?: string; command?: string; args?: string[]; cwd?: string; url?: string; env?: McpKv[]; headers?: McpKv[]; startupTimeoutMs?: number; toolTimeoutMs?: number; allow?: string[] }
export interface McpServer {
  name: string; scope: "project" | "user"; source?: "user" | "project" | "project-compat"; file?: string;
  transport: "stdio" | "http"; status: McpStatus; error?: string; toolCount: number;
  sha256?: string; approved?: boolean; changed?: boolean; userDisabled?: boolean; entry?: McpEntry;
}
export interface McpTool { name: string; exposedName?: string; description?: string; risk: "external" | "read"; readOnly: boolean; readOnlyHint?: boolean; descriptionChanged?: boolean; hidden?: string }
export interface McpDetail extends McpServer { tools: McpTool[]; commandLine?: string; vars?: { name: string; credential: boolean }[]; log?: string[] | string; changes?: string[] }
export interface McpList { servers: McpServer[]; warnings: string[]; files?: { source: string; scope: string; path: string; exists: boolean; writable: boolean }[] }

export const MCP_STATUS_LABEL: Record<McpStatus, string> = { disabled: "Disabled", "needs-approval": "Needs approval", connecting: "Connecting", ready: "Ready", error: "Error", stopped: "Stopped" };
export const MCP_STATUS_TONE: Record<McpStatus, Tone> = { disabled: "dim", "needs-approval": "warn", connecting: "accent", ready: "ok", error: "bad", stopped: "dim" };
const MCP_STATUSES = Object.keys(MCP_STATUS_LABEL);

/** Fold one `mcp.status {server, scope, status, error?, toolCount}` event into the list. Unknown servers are ignored (a reload will add them). */
export function reduceMcpStatus(list: McpList | undefined, ev: any): McpList | undefined {
  if (!list || !ev || typeof ev.server !== "string" || !MCP_STATUSES.includes(ev.status)) return list;
  let hit = false;
  const servers = list.servers.map((s) => {
    if (s.name !== ev.server || (ev.scope && s.scope !== ev.scope)) return s;
    hit = true;
    return { ...s, status: ev.status as McpStatus, error: typeof ev.error === "string" && ev.error ? ev.error : undefined, toolCount: typeof ev.toolCount === "number" ? ev.toolCount : s.toolCount };
  });
  return hit ? { ...list, servers } : list;
}

/** Env/header variables that carry a credential: the user must see "this server will receive your <NAME>". */
export const credentialVars = (d: Pick<McpDetail, "vars">) => (d.vars ?? []).filter((v) => v.credential).map((v) => v.name);
export const mcpToolName = (t: McpTool) => t.exposedName ?? t.name;
export const mcpLogLines = (d: Pick<McpDetail, "log">): string[] => (Array.isArray(d.log) ? d.log : typeof d.log === "string" && d.log ? d.log.split(/\r?\n/) : []);
/** Servers that can run now (used for the agent tool picker). */
export const readyServers = (l?: McpList) => (l?.servers ?? []).filter((s) => s.status === "ready");

export const MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CRED_NAME = /key|token|secret|pass(word|wd)?|auth|credential|bearer|cookie/i;
const REF = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
export const looksLikeCredentialName = (n: string) => CRED_NAME.test(n);
/** A value that is a `${VAR}` reference (or contains one) is not a literal secret. */
export const isEnvReference = (v: string) => REF.test(v);

/** Split a command line the way a user types it: whitespace separated, "double" or 'single' quotes group, no escapes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

export interface McpKvRow { key: string; value: string }
export interface McpForm { name: string; scope: "project" | "user"; transport: "stdio" | "http"; command: string; args: string; url: string; env: McpKvRow[]; headers: McpKvRow[] }
export const EMPTY_MCP_FORM: McpForm = { name: "", scope: "user", transport: "stdio", command: "", args: "", url: "", env: [], headers: [] };

/** Client-side checks (the backend validates again and its message is shown as-is). Returns the entry to send, or errors. */
export function buildMcpEntry(f: McpForm): { entry?: Record<string, unknown>; errors: string[] } {
  const errors: string[] = [];
  const name = f.name.trim();
  if (!name) errors.push("Name is required.");
  else if (!MCP_NAME_RE.test(name)) errors.push("Name must use lowercase letters, digits, - or _ (1 to 32 characters, starting with a letter or digit).");
  else if (name.includes("__")) errors.push("Name cannot contain a double underscore.");
  const rows = (rs: McpKvRow[], what: string) => {
    const rec: Record<string, string> = {};
    for (const r of rs) {
      const k = r.key.trim();
      if (!k && !r.value) continue;
      if (!k) { errors.push(`A ${what} value has no name.`); continue; }
      if (Object.hasOwn(rec, k)) { errors.push(`Duplicate ${what} name ${k}.`); continue; }
      if (f.scope === "project" && r.value && !isEnvReference(r.value) && (looksLikeCredentialName(k) || /^(bearer|basic)\s/i.test(r.value))) {
        errors.push(`${k}: project servers are shared in the repository and cannot hold a literal secret. Use a reference such as \${${k.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}} or add the server in user scope.`);
      }
      rec[k] = r.value;
    }
    return rec;
  };
  const env = rows(f.env, "variable");
  const headers = rows(f.headers, "header");
  const entry: Record<string, unknown> = {};
  if (f.transport === "stdio") {
    const command = f.command.trim();
    if (!command) errors.push("Command is required.");
    entry.type = "stdio"; entry.command = command;
    const args = splitArgs(f.args);
    if (args.length) entry.args = args;
    if (Object.keys(env).length) entry.env = env;
  } else {
    const url = f.url.trim();
    if (!url) errors.push("URL is required.");
    else if (!/^https?:\/\/\S+$/i.test(url)) errors.push("URL must start with http:// or https://.");
    else if (f.scope === "project" && /\/\/[^/]*:[^/]*@/.test(url)) errors.push("Do not put credentials in the URL.");
    entry.type = "http"; entry.url = url;
    if (Object.keys(headers).length) entry.headers = headers;
  }
  return errors.length ? { errors } : { entry, errors };
}

/* ---------------- agents ---------------- */

export type AgentStatus = "enabled" | "disabled" | "shadowed" | "broken";
export type Ceiling = "plan" | "manual" | "auto-edit";
export interface AgentInfo {
  name: string; description: string; tools?: string[]; model?: string; ceiling: Ceiling | string; skills?: string[]; mcp?: string[]; maxSteps?: number;
  scope: "project" | "user"; file?: string; sizeBytes?: number; sha256: string;
  status: AgentStatus; reason?: string; changed?: boolean; shadowedBy?: string; warnings?: string[];
}
export interface AgentsList { agents: AgentInfo[]; warnings: string[]; roots?: { scope: string; dir: string }[]; limits?: { body: number; description: number; maxSteps: number; concurrent: number } }
export interface AgentDetail { agent: AgentInfo & { body?: string }; file: string }
export type Risk = "read" | "write" | "external" | "destructive";
export interface ToolEntry { name: string; risk: Risk; description?: string; mcp?: boolean }
export interface AgentDraft { name: string; description: string; tools?: string[]; model?: string; ceiling?: string; body: string }
export interface AgentGenerated { draft: AgentDraft; requestedNotGranted: string[]; file?: string; warnings?: string[] }

export const AGENT_CEILINGS: { id: Ceiling; label: string; hint: string }[] = [
  { id: "plan", label: "Plan", hint: "Read-only: the agent can look but not change anything." },
  { id: "manual", label: "Manual", hint: "Every change still asks you first." },
  { id: "auto-edit", label: "Auto-edit", hint: "File edits are approved automatically. Connected app actions can still require review." },
];
export const ceilingLabel = (c: string) => AGENT_CEILINGS.find((x) => x.id === c)?.label ?? c;
export const ceilingTone = (c: string): Tone => (c === "auto-edit" ? "warn" : c === "plan" ? "ok" : "accent");
export const AGENT_NAME_RE = /^[a-z0-9-]{1,64}$/;
export const AGENT_MODELS = ["inherit", "fast", "balanced", "deep"] as const;

export const RISK_ORDER: Risk[] = ["read", "write", "external", "destructive"];
export const RISK_LABEL: Record<Risk, string> = { read: "Read", write: "Write", external: "External", destructive: "Destructive" };
export const RISK_TONE: Record<Risk, Tone> = { read: "ok", write: "warn", external: "warn", destructive: "bad" };
export const isGrantRisk = (r: Risk) => r !== "read";

/** Built-in tools plus MCP tools (deduped by name). MCP tools are always external unless the user marked them read-only. */
export function mergeToolCatalogue(builtin: ToolEntry[], mcpDetails: McpDetail[]): ToolEntry[] {
  const seen = new Map<string, ToolEntry>();
  for (const t of builtin) seen.set(t.name, { ...t, mcp: t.mcp ?? t.name.startsWith("mcp__") });
  for (const d of mcpDetails) {
    for (const t of d.tools ?? []) {
      if (t.hidden) continue;
      const name = t.exposedName ?? `mcp__${d.name}__${t.name}`;
      if (!seen.has(name)) seen.set(name, { name, risk: t.risk === "read" ? "read" : "external", description: t.description, mcp: true });
    }
  }
  return [...seen.values()];
}

/** Group by risk (read, write, external, destructive); MCP tools form their own group at the end. Empty groups are dropped. */
export function groupTools(tools: ToolEntry[]): { id: string; label: string; tools: ToolEntry[] }[] {
  const by = (f: (t: ToolEntry) => boolean) => tools.filter(f).sort((a, b) => a.name.localeCompare(b.name));
  const groups: { id: string; label: string; tools: ToolEntry[] }[] = RISK_ORDER.map((r) => ({ id: r, label: RISK_LABEL[r], tools: by((t) => !t.mcp && t.risk === r) }));
  groups.push({ id: "mcp", label: "MCP servers", tools: by((t) => !!t.mcp) });
  return groups.filter((g) => g.tools.length);
}

export interface AgentForm { name: string; description: string; scope: "project" | "user"; ceiling: Ceiling; model: string; tools: string[]; body: string; enableNow: boolean; maxSteps?: number }
export const EMPTY_AGENT_FORM: AgentForm = { name: "", description: "", scope: "project", ceiling: "manual", model: "inherit", tools: [], body: "", enableNow: false };

/** Draft text fills blanks only; it never replaces edits or grants access. */
export function fillAgentTextDraft(f: AgentForm, draft: Partial<Pick<AgentForm, "name" | "description" | "body">>, descriptionLimit = 300): AgentForm {
  return {
    ...f,
    name: f.name.trim() ? f.name : (draft.name ?? "").trim(),
    description: f.description.trim() ? f.description : (draft.description ?? "").trim().replace(/\s+/g, " ").slice(0, descriptionLimit),
    body: f.body.trim() ? f.body : (draft.body ?? "").trim(),
  };
}

export function agentSaveLabel(f: Pick<AgentForm, "scope" | "enableNow">) {
  return f.scope === "user" ? "Save and make available" : f.enableNow ? "Save and enable" : "Save disabled";
}

const q = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim());
/** The file text the backend will write (mirrors core's serializeAgent so the preview is faithful). */
export function agentFileText(f: AgentForm): string {
  const fm = [
    "---", `name: ${f.name.trim()}`, `description: ${q(f.description)}`,
    ...(f.tools.length ? [`tools: [${f.tools.map((t) => JSON.stringify(t)).join(", ")}]`] : []),
    ...(f.model && f.model !== "inherit" ? [`model: ${f.model}`] : []),
    `permissionCeiling: ${f.ceiling}`,
    ...(f.maxSteps ? [`maxSteps: ${f.maxSteps}`] : []),
    "---", "",
  ];
  return fm.join("\n") + f.body.replace(/\r\n?/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
}

export function validateAgentForm(f: AgentForm, limits?: { body: number; description: number }): string[] {
  const e: string[] = [];
  if (!f.name.trim()) e.push("Name is required.");
  else if (!AGENT_NAME_RE.test(f.name.trim())) e.push("Name must use lowercase letters, digits and - (1 to 64 characters).");
  if (!f.description.trim()) e.push("Description is required.");
  else if (f.description.trim().length > (limits?.description ?? 300)) e.push(`Description is longer than ${limits?.description ?? 300} characters.`);
  if (!f.body.trim()) e.push("The system prompt is required.");
  else if (new TextEncoder().encode(f.body).length > (limits?.body ?? 16384)) e.push("The system prompt is too long.");
  return e;
}

/** Params for agents.save. The ceiling can never be allow-all. */
export function agentSaveParams(f: AgentForm, overwrite: boolean) {
  const ceiling: Ceiling = f.ceiling === "plan" || f.ceiling === "auto-edit" ? f.ceiling : "manual";
  return {
    name: f.name.trim(), description: f.description.replace(/\s+/g, " ").trim(), ceiling, scope: f.scope, body: f.body,
    ...(f.tools.length ? { tools: f.tools } : {}), ...(f.model && f.model !== "inherit" ? { model: f.model } : {}),
    ...(f.maxSteps ? { maxSteps: f.maxSteps } : {}),
    ...(overwrite ? { overwrite: true } : {}), ...(f.scope === "project" && f.enableNow ? { enable: true } : {}),
  };
}

/** Apply an AI draft to the form. The draft's tools were already clamped server-side; anything else the user must tick. */
export function applyDraft(f: AgentForm, g: AgentGenerated): AgentForm {
  const d = g.draft;
  const ceiling: Ceiling = d.ceiling === "plan" || d.ceiling === "auto-edit" ? d.ceiling : "manual";
  return { ...f, name: d.name || f.name, description: d.description || f.description, tools: [...(d.tools ?? [])], model: d.model || f.model, ceiling, body: d.body || f.body };
}

export const toggleIn = (list: string[], v: string): string[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
export function agentToolsSummary(a: Pick<AgentInfo, "tools">): string {
  if (!a.tools) return "All read-only tools";
  if (!a.tools.length) return "No tools";
  const mcp = a.tools.filter((t) => t.startsWith("mcp__")).length;
  const rest = a.tools.length - mcp;
  return [rest ? `${rest} tool${rest === 1 ? "" : "s"}` : "", mcp ? `${mcp} MCP` : ""].filter(Boolean).join(" + ");
}
export const AGENT_STATUS_TONE: Record<AgentStatus, Tone> = { enabled: "ok", disabled: "dim", shadowed: "warn", broken: "bad" };
export const agentNeedsReview = (a: Pick<AgentInfo, "scope" | "status">) => a.scope === "project" && a.status !== "enabled";
export const agentRunPrompt = (name: string, task: string) => `Use the ${name} agent to: ${task.trim()}`;

/* ---------------- nested child-agent steps (agent.step events) ---------------- */

export interface ChildStep { id: string; agent: string; tool: string; status: "run" | "denied" | "error"; detail?: string; at: number }
export const MAX_CHILD_STEPS = 60;

export function normalizeChildStep(d: any, seq: number): ChildStep | null {
  if (!d || typeof d.agent !== "string" || typeof d.tool !== "string") return null;
  const status = d.status === "denied" || d.status === "error" ? d.status : "run";
  return { id: `ag${seq}`, agent: d.agent, tool: d.tool, status, ...(typeof d.detail === "string" && d.detail ? { detail: d.detail } : {}), at: typeof d.at === "number" ? d.at : 0 };
}

/** Append a normalized child step (bounded; ids stay unique even after the oldest are dropped). */
export function appendChild(children: ChildStep[] | undefined, d: unknown): ChildStep[] | null {
  const list = children ?? [];
  const last = list[list.length - 1];
  const seq = last ? Number(last.id.slice(2)) + 1 : 1;
  const c = normalizeChildStep(d, seq);
  return c ? [...list, c].slice(-MAX_CHILD_STEPS) : null;
}

/**
 * Append a child step to the nearest parent: the latest still-running `spawn_agent` step, else the latest `spawn_agent` step.
 * Returns the index of the parent in `parents`, or -1 when there is none (the event is dropped: no parent to show it under).
 */
export function findSpawnParent<T extends { tool?: string; name?: string; status: string }>(parents: T[]): number {
  const isSpawn = (s: T) => (s.tool ?? s.name) === "spawn_agent";
  for (let i = parents.length - 1; i >= 0; i--) if (isSpawn(parents[i]!) && parents[i]!.status === "running") return i;
  for (let i = parents.length - 1; i >= 0; i--) if (isSpawn(parents[i]!)) return i;
  return -1;
}
