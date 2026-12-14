import { describe, expect, it } from "vitest";
import {
  agentFileText, agentSaveLabel, agentSaveParams, agentToolsSummary, appendChild, applyDraft, buildMcpEntry, credentialVars, EMPTY_AGENT_FORM, EMPTY_MCP_FORM, fillAgentTextDraft, filterSkills, findSpawnParent,
  groupTools, mergeToolCatalogue, reduceMcpStatus, skillNeedsReview, skillScopeChips, skillWarningChips, splitArgs, splitSkillGroups, validateAgentForm,
  type McpDetail, type McpList, type SkillInfo,
} from "./extensions.js";
import { reduceTurns } from "../hooks/useTurns.js";
import { EMPTY_TASKS, reduceTasks } from "./tasks.js";
import { createExtensionsMock, fakeSha } from "../mock/extensionsMock.js";

const skill = (o: Partial<SkillInfo> = {}): SkillInfo => ({ name: "a", description: "d", source: "user", scope: "user", sha256: "0".repeat(64), status: "enabled", ...o });

describe("skills helpers", () => {
  it("chips: scope, compat, risky flags and changed", () => {
    expect(skillScopeChips(skill({ scope: "project", source: "project" })).map((c) => c.label)).toEqual(["project"]);
    expect(skillScopeChips(skill({ scope: "builtin", source: "builtin" })).map((c) => c.label)).toEqual(["builtin"]);
    expect(skillScopeChips(skill({ source: "user-claude" })).map((c) => c.label)).toEqual(["user", "compat"]);
    const w = skillWarningChips({ flags: ["has-scripts", "mentions-network", "compat-source"], changed: true, overridesBuiltin: true }).map((c) => c.label);
    expect(w).toEqual(["Overrides built-in", "Changed since approved", "Has scripts", "Mentions network"]);
  });
  it("only project skills, claude skills, and built-in overrides that are not enabled need a review", () => {
    expect(skillNeedsReview({ scope: "project", status: "disabled" })).toBe(true);
    expect(skillNeedsReview({ scope: "project", status: "enabled" })).toBe(false);
    expect(skillNeedsReview({ scope: "user", status: "disabled" })).toBe(false);
    expect(skillNeedsReview({ scope: "user", status: "disabled", overridesBuiltin: true })).toBe(true);
    expect(skillNeedsReview({ scope: "builtin", status: "disabled" })).toBe(false);
  });
  it("Claude Code folder skills need the same review and sit in their own group", () => {
    const cl = skill({ name: "c1", source: "user-claude", status: "disabled", reason: "from Claude Code folder — enable to use" });
    const pc = skill({ name: "c2", source: "project-claude", scope: "project", status: "disabled" });
    expect(skillNeedsReview(cl)).toBe(true);
    expect(skillNeedsReview({ ...cl, status: "enabled" })).toBe(false);
    expect(skillNeedsReview(skill({ source: "user", status: "disabled" }))).toBe(false);
    const g = splitSkillGroups([skill({ name: "u" }), cl, pc, skill({ name: "p", source: "project", scope: "project" })]);
    expect(g.main.map((s) => s.name)).toEqual(["u", "p"]);
    expect(g.claude.map((s) => s.name)).toEqual(["c1", "c2"]);
  });
  it("search matches name, description and when-to-use, case-insensitively", () => {
    const l = [skill({ name: "pdf-tool", description: "Summarise" }), skill({ name: "x", description: "y", whenToUse: "On PDF files" })];
    expect(filterSkills(l, "PDF")).toHaveLength(2);
    expect(filterSkills(l, "summar")).toHaveLength(1);
    expect(filterSkills(l, "  ")).toHaveLength(2);
  });
});

describe("mcp status reducer", () => {
  const list = (): McpList => ({ warnings: [], servers: [
    { name: "a", scope: "user", transport: "stdio", status: "connecting", toolCount: 0 },
    { name: "a", scope: "project", transport: "stdio", status: "needs-approval", toolCount: 0 },
  ] });
  it("updates the matching server (by name + scope) and keeps the rest", () => {
    const n = reduceMcpStatus(list(), { server: "a", scope: "user", status: "ready", toolCount: 3 })!;
    expect(n.servers[0]).toMatchObject({ status: "ready", toolCount: 3 });
    expect(n.servers[1]!.status).toBe("needs-approval");
  });
  it("carries and clears the error text", () => {
    const e = reduceMcpStatus(list(), { server: "a", scope: "user", status: "error", error: "boom", toolCount: 0 })!;
    expect(e.servers[0]!.error).toBe("boom");
    expect(reduceMcpStatus(e, { server: "a", scope: "user", status: "ready", toolCount: 1 })!.servers[0]!.error).toBeUndefined();
  });
  it("ignores unknown servers, bad statuses and a missing list", () => {
    const l = list();
    expect(reduceMcpStatus(l, { server: "zzz", status: "ready" })).toBe(l);
    expect(reduceMcpStatus(l, { server: "a", status: "weird" })).toBe(l);
    expect(reduceMcpStatus(undefined, { server: "a", status: "ready" })).toBeUndefined();
  });
  it("lists only credential variables", () => {
    expect(credentialVars({ vars: [{ name: "GITHUB_TOKEN", credential: true }, { name: "LOG", credential: false }] })).toEqual(["GITHUB_TOKEN"]);
  });
});

describe("mcp add form", () => {
  const ok = { ...EMPTY_MCP_FORM, name: "files", command: "npx", args: '-y pkg --dir "My Docs"' };
  it("splits arguments with quotes", () => { expect(splitArgs('-y pkg --dir "My Docs" \'a b\'')).toEqual(["-y", "pkg", "--dir", "My Docs", "a b"]); });
  it("builds a stdio entry", () => {
    const r = buildMcpEntry({ ...ok, env: [{ key: "LOG", value: "1" }] });
    expect(r.errors).toEqual([]);
    expect(r.entry).toEqual({ type: "stdio", command: "npx", args: ["-y", "pkg", "--dir", "My Docs"], env: { LOG: "1" } });
  });
  it("builds an http entry with headers and validates the URL", () => {
    expect(buildMcpEntry({ ...EMPTY_MCP_FORM, name: "n", transport: "http", url: "https://x.test/mcp", headers: [{ key: "Authorization", value: "Bearer ${T}" }] }).entry).toEqual({ type: "http", url: "https://x.test/mcp", headers: { Authorization: "Bearer ${T}" } });
    expect(buildMcpEntry({ ...EMPTY_MCP_FORM, name: "n", transport: "http", url: "ftp://x" }).errors[0]).toMatch(/http/);
  });
  it("validates the name and required fields", () => {
    expect(buildMcpEntry({ ...ok, name: "Bad Name" }).errors[0]).toMatch(/Name must/);
    expect(buildMcpEntry({ ...ok, name: "a__b" }).errors[0]).toMatch(/double underscore/);
    expect(buildMcpEntry({ ...ok, command: "" }).errors).toContain("Command is required.");
    expect(buildMcpEntry({ ...ok, name: "" }).errors).toContain("Name is required.");
  });
  it("rejects literal secrets in project scope but allows references and user scope", () => {
    const secret = { ...ok, scope: "project" as const, env: [{ key: "API_KEY", value: "sk-live-123" }] };
    expect(buildMcpEntry(secret).errors[0]).toMatch(/literal secret/);
    expect(buildMcpEntry({ ...secret, env: [{ key: "API_KEY", value: "${API_KEY}" }] }).errors).toEqual([]);
    expect(buildMcpEntry({ ...secret, scope: "user" }).errors).toEqual([]);
    expect(buildMcpEntry({ ...EMPTY_MCP_FORM, name: "n", scope: "project", transport: "http", url: "https://x.test", headers: [{ key: "X", value: "Bearer abc" }] }).errors[0]).toMatch(/literal secret/);
  });
  it("flags duplicate and nameless rows", () => {
    expect(buildMcpEntry({ ...ok, env: [{ key: "A", value: "1" }, { key: "A", value: "2" }] }).errors[0]).toMatch(/Duplicate/);
    expect(buildMcpEntry({ ...ok, env: [{ key: "", value: "1" }] }).errors[0]).toMatch(/no name/);
    expect(buildMcpEntry({ ...ok, env: [{ key: "", value: "" }] }).errors).toEqual([]);
  });
});

describe("agent tools and form", () => {
  const builtin = [{ name: "read_file", risk: "read" as const }, { name: "write_file", risk: "write" as const }, { name: "bash", risk: "destructive" as const }, { name: "mcp__fs__x", risk: "external" as const }];
  const detail = (tools: McpDetail["tools"]): McpDetail => ({ name: "fs", scope: "user", transport: "stdio", status: "ready", toolCount: tools.length, tools });
  it("merges MCP tools without duplicates and skips hidden ones", () => {
    const m = mergeToolCatalogue(builtin, [detail([{ name: "x", risk: "external", readOnly: false }, { name: "y", risk: "read", readOnly: true, exposedName: "mcp__fs__y" }, { name: "z", risk: "external", readOnly: false, hidden: "cap" }])]);
    expect(m.map((t) => t.name).sort()).toEqual(["bash", "mcp__fs__x", "mcp__fs__y", "read_file", "write_file"]);
    expect(m.find((t) => t.name === "mcp__fs__y")).toMatchObject({ risk: "read", mcp: true });
  });
  it("groups by risk with MCP last and drops empty groups", () => {
    const g = groupTools(mergeToolCatalogue(builtin, []));
    expect(g.map((x) => x.id)).toEqual(["read", "write", "destructive", "mcp"]);
  });
  it("writes the same file text as the backend (round-trip shape)", () => {
    const t = agentFileText({ ...EMPTY_AGENT_FORM, name: "rev", description: "Reviews\ncode", tools: ["read_file", "mcp__fs__x"], model: "deep", ceiling: "plan", body: "\n\nYou review.\n\n" });
    expect(t).toBe('---\nname: rev\ndescription: "Reviews code"\ntools: ["read_file", "mcp__fs__x"]\nmodel: deep\npermissionCeiling: plan\n---\nYou review.\n');
    expect(agentFileText({ ...EMPTY_AGENT_FORM, name: "a", description: "b", body: "c" })).not.toMatch(/tools:|model:/);
  });
  it("validates required fields and the name format", () => {
    expect(validateAgentForm(EMPTY_AGENT_FORM)).toHaveLength(3);
    expect(validateAgentForm({ ...EMPTY_AGENT_FORM, name: "Bad", description: "d", body: "b" })[0]).toMatch(/lowercase/);
    expect(validateAgentForm({ ...EMPTY_AGENT_FORM, name: "ok", description: "d", body: "b" })).toEqual([]);
  });
  it("save params never carry allow-all, omit empty tools, and only enable project agents on request", () => {
    const f = { ...EMPTY_AGENT_FORM, name: " rev ", description: "d", body: "b", scope: "project" as const, enableNow: true };
    expect(agentSaveParams({ ...f, ceiling: "allow-all" as never }, false)).toEqual({ name: "rev", description: "d", ceiling: "manual", scope: "project", body: "b", enable: true });
    expect(agentSaveParams({ ...f, scope: "user", tools: ["read_file"], model: "fast" }, true)).toEqual({ name: "rev", description: "d", ceiling: "manual", scope: "user", body: "b", tools: ["read_file"], model: "fast", overwrite: true });
  });
  it("applying a draft keeps only the draft's (server-clamped) tools", () => {
    const f = applyDraft({ ...EMPTY_AGENT_FORM, tools: ["x"] }, { draft: { name: "n", description: "d", tools: ["read_file"], ceiling: "allow-all", body: "b" }, requestedNotGranted: ["bash"] });
    expect(f).toMatchObject({ name: "n", tools: ["read_file"], ceiling: "manual", body: "b" });
  });
  it("summarises tools", () => {
    expect(agentToolsSummary({})).toBe("All read-only tools");
    expect(agentToolsSummary({ tools: [] })).toBe("No tools");
    expect(agentToolsSummary({ tools: ["a", "b", "mcp__s__t"] })).toBe("2 tools + 1 MCP");
  });
});

describe("agent.step nesting", () => {
  it("picks the running spawn_agent, else the latest one, else none", () => {
    expect(findSpawnParent([{ tool: "spawn_agent", status: "done" }, { tool: "spawn_agent", status: "running" }, { tool: "bash", status: "running" }])).toBe(1);
    expect(findSpawnParent([{ tool: "spawn_agent", status: "done" }, { tool: "bash", status: "done" }])).toBe(0);
    expect(findSpawnParent([{ tool: "bash", status: "running" }])).toBe(-1);
  });
  it("appends bounded children with unique ids and rejects junk", () => {
    let kids = appendChild(undefined, { agent: "r", tool: "read_file", status: "run", detail: "a.ts", at: 5 })!;
    kids = appendChild(kids, { agent: "r", tool: "bash", status: "denied", at: 6 })!;
    expect(kids.map((k) => k.id)).toEqual(["ag1", "ag2"]);
    expect(appendChild(kids, { tool: "x" })).toBeNull();
    let big = kids;
    for (let i = 0; i < 80; i++) big = appendChild(big, { agent: "r", tool: "t", at: i })!;
    expect(big).toHaveLength(60);
    expect(new Set(big.map((k) => k.id)).size).toBe(60);
  });
  it("turn reducer nests children under the running spawn_agent and keeps them across step updates", () => {
    let s = reduceTurns({}, "turn.start", { turnId: "t", startedAt: 1 });
    s = reduceTurns(s, "step", { turnId: "t", id: "sp", kind: "tool", tool: "spawn_agent", title: "spawn_agent", status: "running", startedAt: 1 });
    s = reduceTurns(s, "agent.step", { turnId: "t", agent: "rev", tool: "read_file", status: "run", detail: "a.ts", at: 2 });
    s = reduceTurns(s, "agent.step", { turnId: "t", agent: "rev", tool: "write_file", status: "denied", at: 3 });
    s = reduceTurns(s, "step", { turnId: "t", id: "sp", kind: "tool", tool: "spawn_agent", title: "spawn_agent", status: "done", startedAt: 1, endedAt: 9 });
    const st = s.t!.steps[0]!;
    expect(st.status).toBe("done");
    expect(st.children?.map((c) => [c.agent, c.tool, c.status])).toEqual([["rev", "read_file", "run"], ["rev", "write_file", "denied"]]);
  });
  it("turn reducer drops child steps with no spawn_agent parent or unknown turn", () => {
    const s = reduceTurns({}, "turn.start", { turnId: "t", startedAt: 1 });
    expect(reduceTurns(s, "agent.step", { turnId: "t", agent: "a", tool: "x" })).toBe(s);
    expect(reduceTurns(s, "agent.step", { turnId: "nope", agent: "a", tool: "x" })).toBe(s);
  });
  it("task reducer nests children under the task's spawn_agent step", () => {
    let s = reduceTasks(EMPTY_TASKS, { type: "step", taskId: "k", step: { id: "1", name: "spawn_agent", status: "running" } });
    s = reduceTasks(s, { type: "agentStep", taskId: "k", step: { agent: "rev", tool: "read_file", status: "run", at: 1 } });
    expect(s.detail.k!.steps[0]!.children).toHaveLength(1);
    expect(reduceTasks(s, { type: "agentStep", taskId: "other", step: { agent: "rev", tool: "x" } })).toBe(s);
  });
});

describe("mock backend", () => {
  const mk = () => { const events: any[] = []; const api = createExtensionsMock((event, data) => events.push({ event, data }), () => {}); return { api, events }; };
  it("project skills need the reviewed hash; a stale hash is refused", () => {
    const { api } = mk();
    const list = (api["skills.list"]!({}) as any).skills as SkillInfo[];
    const rn = list.find((s) => s.name === "release-notes")!;
    expect(rn.status).toBe("disabled");
    expect(() => api["skills.enable"]!({ name: "release-notes", sha256: "f".repeat(64) })).toThrow(/changed since it was shown/);
    expect((api["skills.enable"]!({ name: "release-notes", sha256: rn.sha256 }) as any).skill.status).toBe("enabled");
    expect(() => api["skills.enable"]!({ name: "legacy-helper" })).toThrow(/cannot be enabled/);
    const cn = list.find((s) => s.name === "claude-notes")!;
    expect(cn).toMatchObject({ status: "disabled", reason: expect.stringContaining("Claude Code folder") });
    expect(() => api["skills.enable"]!({ name: "claude-notes", sha256: "a".repeat(64) })).toThrow(/changed since it was shown/);
    expect((api["skills.enable"]!({ name: "claude-notes", sha256: cn.sha256 }) as any).skill.status).toBe("enabled");
  });
  it("a project MCP server needs approval with the exact hash, then goes connecting -> ready", () => {
    const { api, events } = mk();
    const d = (api["mcp.get"]!({ server: "docs-search" }) as any).server;
    expect(d.status).toBe("needs-approval");
    expect(() => api["mcp.enable"]!({ server: "docs-search" })).toThrow(/Review the current entry/);
    api["mcp.enable"]!({ server: "docs-search", sha256: d.sha256 });
    expect(events.at(-1).data).toMatchObject({ server: "docs-search", status: "connecting" });
  });
  it("mcp.add rejects project secrets and duplicate names like the backend", () => {
    const { api } = mk();
    expect(() => api["mcp.add"]!({ scope: "project", name: "x", entry: { type: "stdio", command: "c", env: { API_KEY: "abc" } } })).toThrow(/literal secret/);
    expect(() => api["mcp.add"]!({ scope: "user", name: "filesystem", entry: { type: "stdio", command: "c" } })).toThrow(/already exists/);
    expect((api["mcp.add"]!({ scope: "user", name: "new-one", entry: { type: "stdio", command: "c" } }) as any).server.name).toBe("new-one");
  });
  it("agents.generate only grants read tools plus the user's ticked grant", () => {
    const { api } = mk();
    const g = api["agents.generate"]!({ description: "review pull requests" }) as any;
    expect(g.draft.tools).toEqual(["read_file", "search_codebase"]);
    expect(g.requestedNotGranted).toEqual(["write_file", "bash", "gmail_send"]);
    const g2 = api["agents.generate"]!({ description: "review pull requests", grant: ["write_file"] }) as any;
    expect(g2.draft.tools).toContain("write_file");
    expect(g2.requestedNotGranted).not.toContain("write_file");
  });
  it("agents.save refuses to overwrite without the flag and starts project agents disabled", () => {
    const { api } = mk();
    const p = { name: "new-agent", description: "d", ceiling: "manual", scope: "project", body: "b" };
    expect((api["agents.save"]!(p) as any).agent.status).toBe("disabled");
    expect(() => api["agents.save"]!(p)).toThrow(/already exists/);
    expect((api["agents.save"]!({ ...p, overwrite: true, enable: true }) as any).agent.status).toBe("enabled");
    expect(() => api["agents.save"]!({ ...p, name: "z", ceiling: "allow-all" })).toThrow(/allow-all/);
  });
  it("fakeSha is 64 hex chars and deterministic", () => { expect(fakeSha("a")).toMatch(/^[0-9a-f]{64}$/); expect(fakeSha("a")).toBe(fakeSha("a")); expect(fakeSha("a")).not.toBe(fakeSha("b")); });
});

describe("agent creation guidance", () => {
  it("fills blank goal text locally without changing authorization", () => {
    const f = { ...EMPTY_AGENT_FORM, ceiling: "plan" as const };
    const next = fillAgentTextDraft(f, { description: "  Review   notes.  ", body: "  Review notes.  " });
    expect(next).toMatchObject({ name: "", description: "Review notes.", body: "Review notes.", ceiling: "plan", tools: [], scope: "project", enableNow: false });
    expect(agentSaveParams(next, false)).not.toHaveProperty("enable");
  });

  it("does not replace any existing text or apply model-suggested access", () => {
    const f = { ...EMPTY_AGENT_FORM, name: "mine", description: "My description", body: "My instructions", tools: ["read_file"] };
    const model = { name: "model-name", description: "model description", body: "model body", ceiling: "auto-edit", tools: ["bash"], enableNow: true };
    expect(fillAgentTextDraft(f, model)).toEqual(f);
  });

  it("fills only the remaining blank, within the description limit", () => {
    const f = { ...EMPTY_AGENT_FORM, name: "mine", body: "My instructions" };
    expect(fillAgentTextDraft(f, { name: "generated", description: "  a   descriptive goal  ", body: "ignored" }, 13))
      .toMatchObject({ name: "mine", description: "a descriptive", body: "My instructions" });
  });

  it("labels user-scope and explicit project activation without claiming grants", () => {
    expect(agentSaveLabel(EMPTY_AGENT_FORM)).toBe("Save disabled");
    expect(agentSaveLabel({ scope: "project", enableNow: true })).toBe("Save and enable");
    expect(agentSaveLabel({ scope: "user", enableNow: false })).toBe("Save and make available");
  });
});
