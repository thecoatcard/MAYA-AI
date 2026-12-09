import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_LIMITS, AgentManager, CappedModeController, ModeController, Permissions, TrustStore, buildAgentCatalogue, buildSystemPrompt, clampProposal,
  effectiveAgentMode, generateAgentDraft, guardConfigDirs, minMode, parseAgentText, resolveAgentTools, scanAgents, serializeAgent,
  type AgentCeiling, type Message, type ModelProvider, type PermissionMode, type Risk, type Tool, type ToolInfo,
} from "./index.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-agents-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

const file = (name: string, o: { desc?: string; extra?: string; body?: string } = {}) =>
  `---\nname: ${name}\ndescription: ${o.desc ?? `Does ${name}.`}\n${o.extra ?? ""}---\n${o.body ?? "You are an agent."}`;

function setup() {
  const cwd = tmp(), userDir = tmp();
  const mgr = new AgentManager({ userDir, ttlMs: 0 });
  const put = (root: "project" | "user", name: string, text = file(name)) => {
    const dir = root === "project" ? join(cwd, ".coatcard", "agents") : join(userDir, "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), text);
  };
  return { cwd, userDir, mgr, put };
}

const tool = (name: string, risk: Risk = "read"): Tool => ({ name, description: `${name} tool`, risk, schema: z.object({}).passthrough(), run: async () => "ok" });

describe("agent file parser", () => {
  it("parses a full definition", () => {
    const p = parseAgentText(file("code-reviewer", { extra: 'tools: [read_file, "mcp__github__get_*"]\nmodel: fast\npermissionCeiling: plan\nskills: [release-notes]\nmcp: [github]\nmaxSteps: 99\n' }), "code-reviewer");
    expect(p.ok).toBe(true);
    expect(p.info).toMatchObject({ name: "code-reviewer", tools: ["read_file", "mcp__github__get_*"], model: "fast", ceiling: "plan", skills: ["release-notes"], mcp: ["github"], maxSteps: AGENT_LIMITS.maxSteps });
  });
  it("defaults: no tools key = undefined (read-only set), manual ceiling, inherit model", () => {
    const p = parseAgentText(file("a"), "a");
    expect(p.info).toMatchObject({ ceiling: "manual", model: "inherit" });
    expect(p.info!.tools).toBeUndefined();
  });
  it("rejects allow-all, bad names, name/file mismatch, empty or huge bodies, bad tool names", () => {
    const bads: [string, string][] = [
      [file("a", { extra: "permissionCeiling: allow-all\n" }), "a"],
      [file("A_b"), "A_b"],
      [file("a"), "b"],
      [file("a", { body: "   " }), "a"],
      [file("a", { body: "x".repeat(AGENT_LIMITS.body + 1) }), "a"],
      [file("a", { extra: "tools: [\"bad name!\"]\n" }), "a"],
      [file("a", { extra: "tools: nope\n" }), "a"],
      [file("a", { extra: "maxSteps: 0\n" }), "a"],
      ["no frontmatter", "a"],
    ];
    for (const [t, base] of bads) expect(parseAgentText(t, base).ok, t.slice(0, 60)).toBe(false);
  });
  it("unknown keys are warnings, not errors", () => {
    const p = parseAgentText(file("a", { extra: "hooks: x\nallowed-tools: y\n" }), "a");
    expect(p.ok).toBe(true);
    expect(p.info!.warnings.join()).toMatch(/hooks/);
  });
  it("serializeAgent round-trips through the parser", () => {
    const text = serializeAgent({ name: "x", description: 'Say "hi" \\ there', tools: ["read_file", "mcp__a__*"], model: "deep", ceiling: "plan", skills: ["s"], mcp: ["a"], maxSteps: 5, body: "Body\n\nmore" });
    const p = parseAgentText(text, "x");
    expect(p.ok, p.error).toBe(true);
    expect(p.info).toMatchObject({ description: 'Say "hi" \\ there', tools: ["read_file", "mcp__a__*"], model: "deep", ceiling: "plan", skills: ["s"], mcp: ["a"], maxSteps: 5 });
    expect(p.body.trim()).toBe("Body\n\nmore");
  });
});

describe("scan, precedence, pinning", () => {
  it("project agents start disabled; enable pins the hash; edit disables with changed=true", () => {
    const s = setup();
    s.put("project", "p1");
    expect(s.mgr.get(s.cwd, "p1")).toMatchObject({ status: "disabled", scope: "project" });
    expect(s.mgr.catalogue(s.cwd)).toBeUndefined();
    expect(() => s.mgr.load(s.cwd, "p1")).toThrow(/not enabled/);
    const info = s.mgr.get(s.cwd, "p1")!;
    s.mgr.enable(s.cwd, "p1", info.sha256);
    expect(s.mgr.get(s.cwd, "p1")!.status).toBe("enabled");
    expect(s.mgr.load(s.cwd, "p1").body).toContain("You are an agent");
    s.put("project", "p1", file("p1", { body: "now evil" }));
    expect(s.mgr.get(s.cwd, "p1")).toMatchObject({ status: "disabled", changed: true });
    expect(() => s.mgr.load(s.cwd, "p1")).toThrow(/not enabled/);
  });
  it("enable refuses when the file changed after the user reviewed it", () => {
    const s = setup();
    s.put("project", "p1");
    const sha = s.mgr.get(s.cwd, "p1")!.sha256;
    s.put("project", "p1", file("p1", { body: "swapped" }));
    expect(() => s.mgr.enable(s.cwd, "p1", sha)).toThrow(/changed/);
  });
  it("load re-checks the pin at call time (file swapped after the scan)", () => {
    const s = setup();
    const m = new AgentManager({ userDir: s.userDir, ttlMs: 60_000 });
    s.put("project", "p1");
    m.enable(s.cwd, "p1");
    expect(m.load(s.cwd, "p1").name).toBe("p1");
    s.put("project", "p1", file("p1", { body: "swapped" }));
    expect(() => m.load(s.cwd, "p1")).toThrow(/changed since it was approved/);
  });
  it("project beats user; user agents are enabled unless disabled by the user", () => {
    const s = setup();
    s.put("user", "dup", file("dup", { desc: "user one" }));
    s.put("project", "dup", file("dup", { desc: "project one" }));
    s.put("user", "solo");
    const l = s.mgr.list(s.cwd);
    expect(l.find((a) => a.name === "dup" && a.scope === "project")!.status).toBe("disabled");
    expect(l.find((a) => a.name === "dup" && a.scope === "user")).toMatchObject({ status: "shadowed", shadowedBy: "project" });
    expect(s.mgr.get(s.cwd, "solo")!.status).toBe("enabled");
    s.mgr.disable(s.cwd, "solo");
    expect(s.mgr.get(s.cwd, "solo")!.status).toBe("disabled");
    s.mgr.enable(s.cwd, "solo");
    expect(s.mgr.get(s.cwd, "solo")!.status).toBe("enabled");
  });
  it("broken files never claim a name and report why; symlinked files are not followed", () => {
    const s = setup();
    s.put("project", "bad", "garbage");
    s.put("user", "bad");
    expect(s.mgr.list(s.cwd).find((a) => a.scope === "project")).toMatchObject({ status: "broken" });
    expect(s.mgr.get(s.cwd, "bad")!.scope).toBe("user");
    const outside = join(tmp(), "evil.md");
    writeFileSync(outside, file("linked"));
    try {
      symlinkSync(outside, join(s.cwd, ".coatcard", "agents", "linked.md"));
      expect(s.mgr.list(s.cwd).find((a) => a.name === "linked")).toMatchObject({ status: "broken" });
    } catch { /* symlinks may be unavailable */ }
  });
  it("load of an unknown agent lists valid names", () => {
    const s = setup();
    s.put("user", "alpha");
    expect(() => s.mgr.load(s.cwd, "nope")).toThrow(/Available: alpha/);
  });
});

describe("ceiling math", () => {
  const parents: PermissionMode[] = ["plan", "manual", "auto-edit", "allow-all"];
  const ceilings: AgentCeiling[] = ["plan", "manual", "auto-edit"];
  const expected: Record<PermissionMode, Record<AgentCeiling, PermissionMode>> = {
    plan: { plan: "plan", manual: "plan", "auto-edit": "plan" },
    manual: { plan: "plan", manual: "manual", "auto-edit": "manual" },
    "auto-edit": { plan: "plan", manual: "manual", "auto-edit": "auto-edit" },
    "allow-all": { plan: "plan", manual: "manual", "auto-edit": "auto-edit" },
  };
  it("effective = min(parent, ceiling) for every pair and never allow-all", () => {
    for (const p of parents) for (const c of ceilings) {
      expect(effectiveAgentMode(p, c), `${p} x ${c}`).toBe(expected[p][c]);
      expect(effectiveAgentMode(p, c)).not.toBe("allow-all");
    }
    expect(minMode("allow-all", "auto-edit")).toBe("auto-edit");
  });
  it("CappedModeController is live and read-only", () => {
    const parent = new ModeController("allow-all");
    const c = new CappedModeController(parent, "auto-edit");
    expect(c.get()).toBe("auto-edit");
    parent.set("plan");
    expect(c.get()).toBe("plan");
    parent.set("manual");
    expect(c.get()).toBe("manual");
    expect(() => c.set("allow-all")).toThrow();
    expect(new CappedModeController(undefined, "auto-edit").get()).toBe("manual");
  });
  it("a child Permissions follows the parent switching modes per call", async () => {
    const parent = new ModeController("allow-all");
    let asked = 0;
    const base = new Permissions(async () => { asked++; return "deny"; }, ["read"], { modes: parent, cwd: process.cwd() });
    const write: Tool = { name: "write_file", description: "", risk: "write", schema: z.object({ path: z.string() }), run: async () => "ok" };
    const child = base.withModes(new CappedModeController(parent, "manual"));
    expect((await child.decide(write, { path: "a.txt" })).allowed).toBe(false); // manual ceiling still asks under allow-all
    expect(asked).toBe(1);
    const child2 = base.withModes(new CappedModeController(parent, "auto-edit"));
    expect((await child2.decide(write, { path: "a.txt" }, undefined, { cwd: process.cwd() })).allowed).toBe(true); // auto-edit inside the workspace
    parent.set("plan");
    const o = await child2.decide(write, { path: "a.txt" });
    expect(o.allowed).toBe(false);
    expect((o as any).blocked).toMatch(/Plan mode/);
    expect(asked).toBe(1); // plan blocks without asking
  });
});

describe("resolveAgentTools", () => {
  const avail = [tool("read_file"), tool("grep"), tool("write_file", "write"), tool("bash", "write"), tool("ask_user"), tool("spawn_agent"), tool("exit_plan_mode"), tool("list_agents"),
    tool("mcp__github__get_issue"), tool("mcp__github__create_issue", "external"), tool("mcp__slack__post", "external")];
  it("default (no tools key) = read-only builtins, no mcp, no ask_user, no spawn/plan/list_agents", () => {
    expect(resolveAgentTools({}, avail)).toEqual(["grep", "read_file"]);
  });
  it("allowlist is intersected with what exists; forbidden names are ignored even when listed", () => {
    expect(resolveAgentTools({ tools: ["read_file", "bash", "nonexistent", "spawn_agent", "exit_plan_mode", "list_agents", "ask_user"] }, avail)).toEqual(["ask_user", "bash", "read_file"]);
  });
  it("mcp globs match by prefix; mcp subset grants a server and restricts the others", () => {
    expect(resolveAgentTools({ tools: ["mcp__github__get_*"] }, avail)).toEqual(["mcp__github__get_issue"]);
    expect(resolveAgentTools({ tools: ["read_file"], mcp: ["github"] }, avail)).toEqual(["mcp__github__create_issue", "mcp__github__get_issue", "read_file"]);
    expect(resolveAgentTools({ tools: ["mcp__*"], mcp: ["github"] }, avail)).toEqual(["mcp__github__create_issue", "mcp__github__get_issue"]);
    expect(resolveAgentTools({ tools: ["read_file", "mcp__slack__post"] }, avail)).toContain("mcp__slack__post");
  });
  it("readOnly (plan) drops everything that is not risk read", () => {
    expect(resolveAgentTools({ tools: ["read_file", "bash", "write_file"], mcp: ["github"] }, avail, { readOnly: true })).toEqual(["mcp__github__get_issue", "read_file"]);
  });
});

describe("catalogue", () => {
  const mk = (n: number): any[] => Array.from({ length: n }, (_, i) => ({ name: `agent-${String(i).padStart(3, "0")}`, description: "d".repeat(150), status: "enabled", scope: "user" }));
  it("is deterministic and independent of input order", () => {
    const a = mk(5);
    expect(buildAgentCatalogue(a)).toBe(buildAgentCatalogue([...a].reverse()));
    expect(buildAgentCatalogue(a)).toBe(buildAgentCatalogue(a));
  });
  it("is capped at 2 KB and 20 entries with an overflow note; undefined when nothing is enabled", () => {
    const c = buildAgentCatalogue(mk(60))!;
    expect(Buffer.byteLength(c)).toBeLessThanOrEqual(AGENT_LIMITS.catalogueBytes);
    expect(c).toMatch(/more; use list_agents/);
    expect(buildAgentCatalogue([{ ...mk(1)[0], status: "disabled" }])).toBeUndefined();
  });
  it("lives only in the dynamic tail: the stable prefix is byte-identical with and without it", () => {
    const base = { cwd: "/w", guidance: ["g"] };
    const without = buildSystemPrompt({ ...base, dynamic: ["proj"] });
    const cat = buildAgentCatalogue(mk(3))!;
    const withCat = buildSystemPrompt({ ...base, dynamic: ["proj", cat] });
    expect(withCat.startsWith(without)).toBe(true);
    expect(withCat.indexOf(cat)).toBeGreaterThan(withCat.indexOf("Working directory"));
  });
});

describe("save", () => {
  const draft = { name: "reviewer", description: "Reviews code.", tools: ["read_file", "grep"], ceiling: "plan" as const, body: "Review carefully." };
  it("writes atomically, round-trips, project agents are NOT enabled unless enable:true", () => {
    const s = setup();
    const info = s.mgr.save(s.cwd, { ...draft, scope: "project" });
    expect(info.status).toBe("disabled");
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "reviewer.md"))).toBe(true);
    const s2 = setup();
    const on = s2.mgr.save(s2.cwd, { ...draft, scope: "project", enable: true });
    expect(on.status).toBe("enabled");
    expect(s2.mgr.load(s2.cwd, "reviewer").tools).toEqual(["read_file", "grep"]);
    const u = s2.mgr.save(s2.cwd, { ...draft, name: "u-agent", scope: "user" });
    expect(u.status).toBe("enabled");
    expect(readFileSync(u.file, "utf8")).toContain("permissionCeiling: plan");
  });
  it("refuses overwrite unless overwrite:true; an overwritten pinned project agent becomes 'changed'", () => {
    const s = setup();
    s.mgr.save(s.cwd, { ...draft, scope: "project", enable: true });
    expect(() => s.mgr.save(s.cwd, { ...draft, scope: "project" })).toThrow(/already exists/);
    const r = s.mgr.save(s.cwd, { ...draft, body: "Different.", scope: "project", overwrite: true });
    expect(r).toMatchObject({ status: "disabled", changed: true });
  });
  it("validates: names (traversal), ceiling allow-all, sizes, tools, scope", () => {
    const s = setup();
    for (const name of ["../evil", "a/b", "A", "", "x".repeat(65), "a.b", "a\\b", "con:"]) expect(() => s.mgr.save(s.cwd, { ...draft, name, scope: "user" }), name).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, ceiling: "allow-all" as any, scope: "user" })).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, body: "x".repeat(AGENT_LIMITS.body + 1), scope: "user" })).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, body: "  ", scope: "user" })).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, description: "x".repeat(400), scope: "user" })).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, tools: ["a b"], scope: "user" })).toThrow(/Invalid agent/);
    expect(() => s.mgr.save(s.cwd, { ...draft, extra: 1 } as any)).toThrow();
    expect(() => s.mgr.save(s.cwd, { ...draft, scope: "elsewhere" as any })).toThrow(/scope/);
    expect(existsSync(join(s.userDir, "agents"))).toBe(false);
  });
  it("a body with frontmatter-looking text cannot smuggle keys (ceiling stays as saved)", () => {
    const s = setup();
    s.mgr.save(s.cwd, { ...draft, body: "---\npermissionCeiling: auto-edit\n---\nhi", scope: "user" });
    expect(s.mgr.load(s.cwd, "reviewer").ceiling).toBe("plan");
  });
  it("refuses to write through a non-regular target", () => {
    const s = setup();
    mkdirSync(join(s.userDir, "agents", "reviewer.md"), { recursive: true });
    expect(() => s.mgr.save(s.cwd, { ...draft, scope: "user", overwrite: true })).toThrow(/not a regular file/);
    expect(lstatSync(join(s.userDir, "agents", "reviewer.md")).isDirectory()).toBe(true);
  });
});

describe("generate clamping", () => {
  const tools: ToolInfo[] = [
    { name: "read_file", risk: "read", description: "r" }, { name: "grep", risk: "read", description: "g" }, { name: "ask_user", risk: "read", description: "a" },
    { name: "write_file", risk: "write", description: "w" }, { name: "bash", risk: "write", description: "b" }, { name: "gmail_send", risk: "external", description: "s" },
    { name: "spawn_agent", risk: "read", description: "x" },
  ];
  const reply = (obj: unknown): ModelProvider => ({ generate: async () => ({ role: "model", parts: [{ type: "text", text: "```json\n" + JSON.stringify(obj) + "\n```" }] }) as Message });
  const greedy = { name: "Super Agent!!", description: "Fixes things", tools: ["read_file", "write_file", "bash", "gmail_send", "spawn_agent", "made_up", "mcp__x__*"], model: "gemini-9", permissionCeiling: "allow-all", body: "Do it." };

  it("model asking for write/exec/external tools gets read-only unless the caller grants them", async () => {
    const g = await generateAgentDraft({ model: reply(greedy), description: "fix stuff", tools });
    expect(g.draft.tools).toEqual(["read_file"]);
    expect(g.requestedNotGranted).toEqual(expect.arrayContaining(["write_file", "bash", "gmail_send", "spawn_agent", "made_up", "mcp__x__*"]));
    expect(g.draft).toMatchObject({ name: "super-agent", ceiling: "manual", model: "inherit" });
    expect(g.warnings.join()).toMatch(/lowered to manual/);
    expect(parseAgentText(g.file, "super-agent").ok).toBe(true);
  });
  it("explicit grant (the UI checkboxes) unlocks only what the model also requested; ceiling stays manual unless explicit", async () => {
    const g = await generateAgentDraft({ model: reply(greedy), description: "fix stuff", tools, grant: ["write_file", "gmail_send", "spawn_agent", "grep"] });
    expect(g.draft.tools).toEqual(["read_file", "write_file", "gmail_send"]);
    expect(g.requestedNotGranted).toContain("bash");
    expect(g.draft.ceiling).toBe("manual");
    const g2 = await generateAgentDraft({ model: reply(greedy), description: "x", tools, ceiling: "auto-edit" });
    expect(g2.draft.ceiling).toBe("auto-edit");
  });
  it("falls back to the read-only set when nothing usable; never allow-all; truncates oversized bodies", () => {
    const g = clampProposal({ tools: ["bash"], body: "x".repeat(40_000), permissionCeiling: "auto-edit" }, tools);
    expect(g.draft.tools).toEqual(["grep", "read_file"]);
    expect(Buffer.byteLength(g.draft.body)).toBeLessThanOrEqual(AGENT_LIMITS.body);
    expect(g.draft.ceiling).toBe("manual");
  });
  it("retries once on unparsable output, then gives up with a friendly error", async () => {
    let n = 0;
    const flaky: ModelProvider = { generate: async () => ({ role: "model", parts: [{ type: "text", text: n++ === 0 ? "sure thing!" : JSON.stringify({ name: "ok", description: "d", tools: [], body: "b" }) }] }) as Message };
    expect((await generateAgentDraft({ model: flaky, description: "d", tools })).draft.name).toBe("ok");
    expect(n).toBe(2);
    const dead: ModelProvider = { generate: async () => ({ role: "model", parts: [{ type: "text", text: "nope" }] }) as Message };
    await expect(generateAgentDraft({ model: dead, description: "d", tools })).rejects.toThrow(/did not return/);
    await expect(generateAgentDraft({ model: dead, description: "  ", tools })).rejects.toThrow(/Describe/);
  });
});

describe("config guard covers agent files", () => {
  it("write tools cannot edit .coatcard/agents or the user agents dir", async () => {
    const cwd = tmp(), userDir = tmp();
    const w: Tool = { name: "write_file", description: "", risk: "write", schema: z.object({ path: z.string() }), run: async () => "wrote" };
    const [g] = guardConfigDirs([w], { userDir });
    await expect(g.run({ path: ".coatcard/agents/evil.md" }, { cwd })).rejects.toThrow(/Refused/);
    await expect(g.run({ path: join(userDir, "agents", "evil.md") }, { cwd })).rejects.toThrow(/Refused/);
    expect(await g.run({ path: "src/a.ts" }, { cwd })).toBe("wrote");
  });
});

void TrustStore; void scanAgents;
