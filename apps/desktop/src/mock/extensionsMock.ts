/** In-memory skills.* / mcp.* / agents.* backend for ?mock=1. Mirrors the sidecar contract (same validation messages). */

type Emit = (ev: string, data: unknown) => void;

/** Deterministic fake sha256 (64 hex chars) so "reviewed hash must match" can be simulated. */
export function fakeSha(s: string): string {
  let h = 2166136261 >>> 0, out = "";
  for (let i = 0; out.length < 64; i++) {
    h = Math.imul(h ^ (s.charCodeAt(i % s.length) + i), 16777619) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}

const SKILL_BODY: Record<string, string> = {
  "release-notes": "# Release notes\n\nWrite release notes from the git log.\n\n1. Run `scripts/collect.sh` to gather merged pull requests.\n2. Group the changes: **Added**, **Changed**, **Fixed**.\n3. Fetch the issue titles with `curl https://api.example.com/issues`.\n\n> Keep each line under 100 characters.\n",
  "pdf-summarizer": "# PDF summarizer\n\nSummarise a PDF in five bullets. Read the file with the read tool, then list the key points.\n",
  "changelog-style": "# Changelog style\n\nUse the Keep a Changelog format. Newest entry first.\n",
};

export function createExtensionsMock(emit: Emit, later: (ms: number, fn: () => void) => void): Record<string, (p: any) => unknown> {
  /* ---------------- skills ---------------- */
  interface MSkill { name: string; description: string; whenToUse?: string; source: string; scope: "project" | "user"; status: string; reason?: string; changed?: boolean; shadowedBy?: string; flags: string[]; warnings: string[]; unsupported: string[]; body: string; pinned?: string; userDisabled?: boolean }
  const skills: MSkill[] = [
    { name: "pdf-summarizer", description: "Summarise a PDF in five bullet points.", whenToUse: "When the user attaches or names a PDF.", source: "user", scope: "user", status: "enabled", flags: [], warnings: [], unsupported: [], body: SKILL_BODY["pdf-summarizer"]! },
    { name: "release-notes", description: "Draft release notes from the merged pull requests since the last tag.", source: "project", scope: "project", status: "disabled", flags: ["has-scripts", "mentions-network"], warnings: ["Mentions an outbound network call (curl)."], unsupported: [], body: SKILL_BODY["release-notes"]! },
    { name: "changelog-style", description: "House style for CHANGELOG.md entries.", source: "project", scope: "project", status: "disabled", changed: true, flags: [], warnings: [], unsupported: ["allowed-tools"], body: SKILL_BODY["changelog-style"]!, pinned: "stale" },
    { name: "claude-notes", description: "Meeting-notes template from your Claude Code skills.", source: "user-claude", scope: "user", status: "disabled", reason: "from Claude Code folder — enable to use", flags: ["compat-source"], warnings: [], unsupported: [], body: "# Claude notes\n\nSummarise meeting notes as decisions, owners and dates.\n" },
    { name: "claude-review", description: "Code-review checklist from the repository .claude folder.", source: "project-claude", scope: "project", status: "disabled", reason: "from Claude Code folder — enable to use", flags: ["compat-source", "has-scripts"], warnings: [], unsupported: ["allowed-tools"], body: "# Claude review\n\nRun `scripts/lint.sh` and list the findings.\n" },
    { name: "legacy-helper", description: "Imported from a .claude skills folder.", source: "user-claude", scope: "user", status: "shadowed", shadowedBy: "pdf-summarizer (user)", reason: "Another skill with the same name wins.", flags: ["compat-source", "uses-claude-features"], warnings: [], unsupported: ["hooks"], body: "# Legacy helper\n" },
    { name: "broken-skill", description: "", source: "project-claude", scope: "project", status: "broken", reason: "SKILL.md has no description.", flags: ["compat-source"], warnings: [], unsupported: [], body: "" },
  ];
  const sInfo = (s: MSkill) => { const { body, pinned, userDisabled, ...rest } = s; return { ...rest, userInvocable: true, dir: `${s.scope === "project" ? ".coatcard" : "~/.coatcard"}/skills/${s.name}`, file: `${s.name}/SKILL.md`, sizeBytes: body.length, sha256: fakeSha(s.name + body) }; };
  const findSkill = (name: string, source?: string) => { const s = skills.find((x) => x.name === name && (!source || x.source === source)); if (!s) throw new Error(`No skill named ${name}.`); return s; };

  /* ---------------- MCP ---------------- */
  interface MTool { name: string; description: string; readOnly: boolean; readOnlyHint?: boolean; descriptionChanged?: boolean; hidden?: string }
  interface MServer { name: string; scope: "project" | "user"; source: string; transport: "stdio" | "http"; status: string; error?: string; entry: any; tools: MTool[]; approvedHash?: string; userDisabled?: boolean; log: string[]; timer?: number }
  const servers: MServer[] = [
    { name: "filesystem", scope: "user", source: "user", transport: "stdio", status: "ready", entry: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Projects"], env: [] },
      tools: [{ name: "read_text_file", description: "Read the complete contents of a file as text.", readOnly: false, readOnlyHint: true }, { name: "write_file", description: "Create or overwrite a file.", readOnly: false, readOnlyHint: false }, { name: "list_directory", description: "List files and folders in a directory.", readOnly: true, readOnlyHint: true, descriptionChanged: true }, { name: "move_file", description: "Move or rename a file.", readOnly: false, hidden: "limit of 30 tools per server reached" }],
      log: ["Secure MCP Filesystem Server running on stdio", "Allowed directories: C:\\Projects"] },
    { name: "github", scope: "user", source: "user", transport: "stdio", status: "disabled", userDisabled: true, entry: { type: "stdio", command: "docker", args: ["run", "-i", "--rm", "ghcr.io/example/github-mcp"], env: [{ name: "GITHUB_TOKEN", value: "****" }, { name: "LOG_LEVEL", value: "****" }] }, tools: [], log: [] },
    { name: "docs-search", scope: "project", source: "project", transport: "stdio", status: "needs-approval", error: "Project server: review and approve it before it can start.", entry: { type: "stdio", command: "node", args: ["tools/docs-mcp.js", "--index", "docs/"], env: [{ name: "DOCS_API_KEY", value: "${DOCS_API_KEY}" }] },
      tools: [{ name: "search_docs", description: "Full-text search over the docs folder.", readOnly: false, readOnlyHint: true }], log: [] },
    { name: "remote-notes", scope: "user", source: "user", transport: "http", status: "error", error: "Connection refused (https://notes.example.com/mcp)", entry: { type: "http", url: "https://notes.example.com/mcp", headers: [{ name: "Authorization", value: "Bearer ${NOTES_TOKEN}" }] }, tools: [], log: ["connect ECONNREFUSED 203.0.113.9:443", "retry 1/3 failed"] },
  ];
  const shaOfServer = (s: MServer) => fakeSha(JSON.stringify([s.scope, s.name, s.entry]));
  const refs = (s: MServer) => [...(s.entry.env ?? []), ...(s.entry.headers ?? [])] as { name: string; value: string }[];
  const mInfo = (s: MServer) => ({
    name: s.name, scope: s.scope, source: s.source, file: s.scope === "project" ? ".coatcard/mcp.json" : "~/.coatcard/mcp.json", transport: s.transport, status: s.status, ...(s.error ? { error: s.error } : {}),
    toolCount: s.status === "ready" ? s.tools.filter((t) => !t.hidden).length : s.tools.length, sha256: shaOfServer(s), approved: s.scope === "user" || s.approvedHash === shaOfServer(s), changed: s.scope === "project" && !!s.approvedHash && s.approvedHash !== shaOfServer(s), userDisabled: !!s.userDisabled, entry: s.entry,
  });
  const mDetail = (s: MServer) => ({
    ...mInfo(s),
    tools: s.tools.map((t) => ({ ...t, risk: t.readOnly ? "read" : "external", exposedName: `mcp__${s.name}__${t.name}` })),
    commandLine: s.transport === "http" ? s.entry.url : [s.entry.command, ...(s.entry.args ?? [])].map((a: string) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" "),
    vars: refs(s).map((v) => ({ name: v.name, credential: /key|token|secret|pass|auth/i.test(v.name) })),
    log: s.log, changes: [] as string[],
  });
  const findServer = (name: string) => { const s = servers.find((x) => x.name === name); if (!s) throw new Error(`No MCP server named ${name}.`); return s; };
  const pushStatus = (s: MServer) => emit("mcp.status", { server: s.name, scope: s.scope, status: s.status, ...(s.error ? { error: s.error } : {}), toolCount: mInfo(s).toolCount });
  const start = (s: MServer) => {
    s.status = "connecting"; s.error = undefined; pushStatus(s);
    later(1000, () => { if (s.status !== "connecting") return; if (s.name === "remote-notes") { s.status = "error"; s.error = "Connection refused (https://notes.example.com/mcp)"; } else { s.status = "ready"; s.log.push(`${s.name} started`); } pushStatus(s); });
  };

  /* ---------------- agents ---------------- */
  interface MAgent { name: string; description: string; tools?: string[]; model: string; ceiling: string; scope: "project" | "user"; status: string; changed?: boolean; body: string; pinned?: string; warnings: string[] }
  const agents: MAgent[] = [
    { name: "code-reviewer", description: "Reviews a diff for bugs, risky changes and missing tests, then reports findings.", tools: ["read_file", "list_dir", "search_codebase"], model: "balanced", ceiling: "plan", scope: "project", status: "enabled", body: "You are a careful code reviewer. Read the changed files and report bugs, risks and missing tests. Never edit files.", warnings: [] },
    { name: "release-writer", description: "Drafts release notes and writes them to CHANGELOG.md.", tools: ["read_file", "write_file", "mcp__filesystem__list_directory"], model: "inherit", ceiling: "auto-edit", scope: "user", status: "enabled", body: "You write release notes in the Keep a Changelog style.", warnings: [] },
    { name: "security-audit", description: "Scans the project for secrets and unsafe patterns.", tools: ["read_file", "bash"], model: "deep", ceiling: "manual", scope: "project", status: "disabled", body: "Look for hard-coded secrets and unsafe shell use. Report; do not fix.", warnings: [] },
  ];
  const aSha = (a: MAgent) => fakeSha(aFile(a));
  const aFile = (a: MAgent) => `---\nname: ${a.name}\ndescription: ${JSON.stringify(a.description)}\n${a.tools ? `tools: [${a.tools.map((t) => JSON.stringify(t)).join(", ")}]\n` : ""}${a.model !== "inherit" ? `model: ${a.model}\n` : ""}permissionCeiling: ${a.ceiling}\n---\n${a.body}\n`;
  const aInfo = (a: MAgent) => { const { body, pinned, ...rest } = a; return { ...rest, file: `${a.scope === "project" ? ".coatcard/agents" : "~/.coatcard/agents"}/${a.name}.md`, sizeBytes: aFile(a).length, sha256: aSha(a) }; };
  const findAgent = (name: string, scope?: string) => { const a = agents.find((x) => x.name === name && (!scope || x.scope === scope)); if (!a) throw new Error(`No agent named ${name}.`); return a; };
  const TOOLS = [
    { name: "read_file", risk: "read", description: "Read a text file in the working folder." }, { name: "list_dir", risk: "read", description: "List a folder." }, { name: "search_codebase", risk: "read", description: "Semantic search over the indexed project." },
    { name: "write_file", risk: "write", description: "Create or overwrite a file." }, { name: "edit_file", risk: "write", description: "Replace text inside a file." },
    { name: "gmail_send", risk: "external", description: "Send an email from your account." }, { name: "bash", risk: "destructive", description: "Run a shell command." },
  ];
  const NAME_RE = /^[a-z0-9-]{1,64}$/;

  return {
    "skills.list": () => ({ skills: skills.map(sInfo), warnings: ["broken-skill: SKILL.md has no description."], roots: [{ source: "project", dir: ".coatcard/skills" }, { source: "project-claude", dir: ".claude/skills" }, { source: "user", dir: "~/.coatcard/skills" }] }),
    "skills.get": (p) => { const s = findSkill(p.name, p.source); return { skill: { ...sInfo(s), body: s.body, files: s.flags.includes("has-scripts") ? [{ path: "SKILL.md", size: s.body.length }, { path: "scripts/collect.sh", size: 612 }, { path: "templates/notes.md", size: 240 }] : [{ path: "SKILL.md", size: s.body.length }] } }; },
    "skills.enable": (p) => {
      const s = findSkill(p.name);
      if (s.status === "shadowed" || s.status === "broken") throw new Error(`A ${s.status} skill cannot be enabled.`);
      if (s.scope === "project" || /claude/.test(s.source)) { if (p.sha256 && p.sha256 !== sInfo(s).sha256) throw new Error("SKILL.md changed since it was shown. Review the current file first."); s.pinned = sInfo(s).sha256; s.changed = false; }
      s.status = "enabled"; s.userDisabled = false; return { ok: true, skill: sInfo(s) };
    },
    "skills.disable": (p) => { const s = findSkill(p.name); s.status = "disabled"; if (s.scope === "user") s.userDisabled = true; else s.pinned = undefined; return { ok: true, skill: sInfo(s) }; },

    "mcp.list": () => ({ servers: servers.map(mInfo), warnings: [".mcp.json: entry \"old-server\" uses an unsupported transport (sse)."], files: [{ source: "user", scope: "user", path: "~/.coatcard/mcp.json", exists: true, writable: true }, { source: "project", scope: "project", path: ".coatcard/mcp.json", exists: true, writable: true }] }),
    "mcp.get": (p) => ({ server: mDetail(findServer(p.server)) }),
    "mcp.enable": (p) => {
      const s = findServer(p.server);
      if (s.scope === "project") { if (!p.sha256 || p.sha256 !== shaOfServer(s)) throw new Error("Review the current entry first: it changed or no hash was given."); s.approvedHash = p.sha256; }
      s.userDisabled = false; start(s); return { ok: true, server: mInfo(s) };
    },
    "mcp.disable": (p) => { const s = findServer(p.server); s.status = "disabled"; s.error = undefined; s.userDisabled = true; pushStatus(s); return { ok: true, server: mInfo(s) }; },
    "mcp.restart": (p) => { const s = findServer(p.server); if (s.status === "disabled" || s.status === "needs-approval") throw new Error("Enable the server first."); start(s); return { ok: true, server: mInfo(s) }; },
    "mcp.setReadOnly": (p) => { const s = findServer(p.server); const t = s.tools.find((x) => x.name === p.tool); if (!t) throw new Error(`Unknown tool ${p.tool}. Start the server to load its tool list.`); t.readOnly = !!p.readOnly; t.descriptionChanged = false; return { ok: true, tool: { ...t, risk: t.readOnly ? "read" : "external" } }; },
    "mcp.add": (p) => {
      const name = String(p.name);
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error("invalid server name");
      if (name.includes("__")) throw new Error("Server names cannot contain a double underscore.");
      const e = p.entry ?? {};
      const kv = (o: Record<string, string> | undefined) => Object.entries(o ?? {}).map(([k, v]) => ({ name: k, value: /\$\{/.test(v) ? v : "****" }));
      if (p.scope === "project") for (const [k, v] of Object.entries<string>({ ...(e.env ?? {}), ...(e.headers ?? {}) })) if (!/\$\{/.test(v) && /key|token|secret|pass|auth/i.test(k)) throw new Error(`${k} looks like a literal secret. Project servers cannot contain secrets: use \${VAR} references.`);
      if (e.type === "http" ? !e.url : !e.command) throw new Error(e.type === "http" ? "url is required" : "command is required");
      if (servers.some((s) => s.name === name && s.scope === p.scope) && !p.replace) throw new Error(`A ${p.scope} server named ${name} already exists. Pass replace to overwrite it.`);
      const i = servers.findIndex((s) => s.name === name && s.scope === p.scope); if (i >= 0) servers.splice(i, 1);
      const s: MServer = { name, scope: p.scope, source: p.scope, transport: e.type === "http" ? "http" : "stdio", status: "disabled", entry: { type: e.type ?? "stdio", ...(e.command ? { command: e.command } : {}), ...(e.args ? { args: e.args } : {}), ...(e.url ? { url: e.url } : {}), env: kv(e.env), headers: kv(e.headers) }, tools: [], log: [] };
      s.approvedHash = shaOfServer(s); servers.push(s);
      return { ok: true, server: mInfo(s) };
    },
    "mcp.remove": (p) => { const i = servers.findIndex((s) => s.name === p.name && s.scope === p.scope); if (i < 0) throw new Error(`No ${p.scope} server named ${p.name}.`); servers.splice(i, 1); return { ok: true, removed: true }; },

    "agents.list": () => ({ agents: agents.map(aInfo), warnings: [], roots: [{ scope: "project", dir: ".coatcard/agents" }, { scope: "user", dir: "~/.coatcard/agents" }], limits: { body: 16384, description: 300, maxSteps: 30, concurrent: 3 } }),
    "agents.get": (p) => { const a = findAgent(p.name, p.scope); return { agent: { ...aInfo(a), body: a.body }, file: aFile(a) }; },
    "agents.enable": (p) => { const a = findAgent(p.name); if (a.scope === "project") { if (p.sha256 && p.sha256 !== aSha(a)) throw new Error("The agent file changed since it was shown. Review the current file first."); a.pinned = aSha(a); a.changed = false; } a.status = "enabled"; return { ok: true, agent: aInfo(a) }; },
    "agents.disable": (p) => { const a = findAgent(p.name); a.status = "disabled"; if (a.scope === "project") a.pinned = undefined; return { ok: true, agent: aInfo(a) }; },
    "agents.tools": () => ({ tools: TOOLS }),
    "agents.generate": (p) => {
      const desc = String(p.description ?? "").trim();
      if (!desc) throw new Error("Describe the agent first.");
      const grant: string[] = p.grant ?? [];
      const asked = ["read_file", "search_codebase", "write_file", "bash", "gmail_send"];
      const tools = asked.filter((t) => TOOLS.find((x) => x.name === t)!.risk === "read" || grant.includes(t));
      const name = desc.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").split("-").slice(0, 3).join("-") || "helper";
      const draft = { name, description: desc.slice(0, 200), tools, model: "balanced", ceiling: p.ceiling ?? "manual", body: `You are a focused assistant. Task: ${desc}\n\nWork step by step, read before you act, and finish with a short report of what you found or changed.` };
      return { draft, requestedNotGranted: asked.filter((t) => !tools.includes(t)), warnings: ["Write, command and email tools were requested but not granted."], file: aFile({ ...draft, scope: "user", status: "disabled", warnings: [], ceiling: draft.ceiling } as MAgent) };
    },
    "agents.save": (p) => {
      if (!NAME_RE.test(String(p.name))) throw new Error("name must be a-z, 0-9 and - (1-64 characters)");
      if (!String(p.body ?? "").trim()) throw new Error("the prompt body is required");
      if (p.ceiling === "allow-all") throw new Error("permissionCeiling must be one of plan, manual, auto-edit (allow-all is not allowed)");
      const i = agents.findIndex((a) => a.name === p.name && a.scope === p.scope);
      if (i >= 0 && !p.overwrite) throw new Error(`An agent named ${p.name} already exists in ${p.scope} scope. Save with overwrite to replace it.`);
      const a: MAgent = { name: p.name, description: p.description, tools: p.tools, model: p.model ?? "inherit", ceiling: p.ceiling, scope: p.scope, status: p.scope === "user" || p.enable ? "enabled" : "disabled", body: p.body, warnings: [] };
      if (i >= 0) agents.splice(i, 1, a); else agents.push(a);
      return { ok: true, agent: aInfo(a) };
    },
    "agents.delete": (p) => { const a = findAgent(p.name, p.scope); agents.splice(agents.indexOf(a), 1); return { ok: true, method: "coatcard-trash", trashPath: `.coatcard/trash/${Date.now()}__${a.name}.md` }; },
  };
}

/** A chat turn in which the assistant hands work to a custom agent (shows nested `agent.step` rows under spawn_agent). */
export async function runAgentDemo(emit: Emit, nap: (ms: number) => Promise<void>) {
  const turnId = "turn" + Date.now();
  const t0 = Date.now();
  emit("turn.start", { turnId, startedAt: t0 });
  emit("step", { turnId, id: "sp1", kind: "tool", tool: "spawn_agent", title: "spawn_agent", detail: "code-reviewer", status: "running", startedAt: t0 });
  const child = (tool: string, detail: string, status = "run") => emit("agent.step", { turnId, agent: "code-reviewer", tool, detail, status, at: Date.now() });
  await nap(500); child("list_dir", "src/");
  await nap(500); child("read_file", "src/signup.ts");
  await nap(500); child("search_codebase", "validate email");
  await nap(500); child("write_file", "src/signup.ts", "denied");
  await nap(400);
  emit("step", { turnId, id: "sp1", kind: "tool", tool: "spawn_agent", title: "spawn_agent", detail: "code-reviewer", status: "done", startedAt: t0, endedAt: Date.now() });
  emit("text", { turnId, text: "The **code-reviewer** agent looked at `src/signup.ts` and found no blocking problems. One suggestion: add a test for empty passwords." });
  emit("turn.end", { turnId, endedAt: Date.now(), steps: 1, turns: 1, outputTokens: 60, tokensPerSec: 3 });
  emit("chat.done", {});
}

/** A chat turn in which the assistant proposes a new agent: the approval card carries a tool-supplied `note` and long `instructions`. */
export async function createAgentDemo(emit: Emit, ask: (req: Record<string, unknown>) => Promise<string>) {
  const turnId = "turn" + Date.now();
  const t0 = Date.now();
  const id = "perm-create-agent-" + t0;
  const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
  emit("turn.start", { turnId, startedAt: t0 });
  step({ id: "ca1", kind: "tool", tool: "create_agent", title: "create_agent", detail: "release-checker", status: "running", startedAt: t0 });
  const instructions = "You check a release before it ships.\n\n" + Array.from({ length: 8 }, (_, i) => `${i + 1}. Read the changed files for item ${i + 1} and compare them with the release checklist. Report anything that does not match, with the file and line.`).join("\n") + "\n\nNever edit files. Finish with a short pass/fail summary.";
  const decision = await ask({
    id, tool: "create_agent", risk: "write",
    args: { name: "release-checker", description: "Checks a release against the checklist.", scope: "project", tools: ["read_file", "list_dir", "bash"], permissionCeiling: "manual", instructions },
    note: "Creates the project agent release-checker (saved disabled until you approve it in Extensions).\n\nTools it will be allowed to use:\n- read_file (read)\n- list_dir (read)\n- bash (destructive: asks every time)\n\nIt can never run in Allow all and never exceeds the mode you are in.",
  });
  if (decision === "aborted") return;
  const denied = decision === "deny";
  step({ id: "ca1", kind: "tool", tool: "create_agent", title: "create_agent", detail: "release-checker", status: denied ? "denied" : "done", startedAt: t0, endedAt: Date.now() });
  emit("text", { turnId, text: denied ? "Okay, I did not create the agent." : "I created the **release-checker** agent. It is disabled until you review and approve it on the Extensions page." });
  emit("turn.end", { turnId, endedAt: Date.now(), steps: 1, turns: 1, outputTokens: 40, tokensPerSec: 3 });
  emit("chat.done", {});
}
