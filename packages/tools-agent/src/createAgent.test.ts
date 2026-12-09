import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager, ModeController, Permissions, type ToolInfo } from "@coatcard/core";
import { makeCreateAgentTool } from "./index.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-ca-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

const infos: ToolInfo[] = [
  { name: "read_file", risk: "read", description: "" }, { name: "grep", risk: "read", description: "" },
  { name: "write_file", risk: "write", description: "" }, { name: "bash", risk: "write", description: "" },
  { name: "gmail_send", risk: "external", description: "" }, { name: "spawn_agent", risk: "read", description: "" },
];
function setup(mode = "manual") {
  const cwd = tmp(), userDir = tmp();
  const agents = new AgentManager({ userDir, ttlMs: 0 });
  const modes = new ModeController(mode as any);
  const tool = makeCreateAgentTool({ agents, tools: () => infos, modes });
  return { cwd, userDir, agents, modes, tool, ctx: { cwd } };
}
const base = { name: "code-reviewer", description: "Reviews code", scope: "project" as const, instructions: "You review code and report findings." };

describe("create_agent", () => {
  it("saves a project agent DISABLED with a read-only default and tells how to enable it", async () => {
    const s = setup();
    const out = await s.tool.run({ ...base }, s.ctx);
    expect(out).toMatch(/DISABLED/);
    expect(out).toMatch(/\/agents enable code-reviewer/);
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "code-reviewer.md"))).toBe(true);
    const a = s.agents.get(s.cwd, "code-reviewer")!;
    expect(a.status).toBe("disabled");
    expect(a.ceiling).toBe("manual");
    expect(a.tools).toBeUndefined(); // default read-only set
    expect(() => s.agents.load(s.cwd, "code-reviewer")).toThrow(/not enabled/);
    s.agents.enable(s.cwd, "code-reviewer"); // enable flow
    expect(s.agents.load(s.cwd, "code-reviewer").body).toContain("review code");
  });
  it("user scope lands in the user dir and is enabled", async () => {
    const s = setup();
    const out = await s.tool.run({ ...base, scope: "user" }, s.ctx);
    expect(existsSync(join(s.userDir, "agents", "code-reviewer.md"))).toBe(true);
    expect(out).toMatch(/enabled/);
    expect(existsSync(join(s.cwd, ".coatcard", "agents"))).toBe(false);
  });
  it("clamps tools: unknown/forbidden dropped, broader tools are an explicit grant listed in the note with escalated risk", async () => {
    const s = setup();
    const args = { ...base, tools: ["read_file", "write_file", "bash", "spawn_agent", "create_agent", "nope"] };
    const note = s.tool.approvalNote!(args, s.ctx)!;
    expect(note).toMatch(/APPROVING GRANTS.*write_file \[write\].*bash \[write\]/);
    expect(note).toMatch(/Not granted.*spawn_agent.*create_agent.*nope/);
    expect(note).toMatch(/Saved DISABLED/);
    expect(s.tool.riskFor!(args, s.ctx)).toBe("external");
    expect(s.tool.riskFor!({ ...base, tools: ["read_file", "grep"] }, s.ctx)).toBeUndefined();
    const out = await s.tool.run(args, s.ctx);
    expect(out).toMatch(/Granted/);
    expect(s.agents.get(s.cwd, "code-reviewer")!.tools).toEqual(["read_file", "write_file", "bash"]);
  });
  it("a read-only tool request needs no grant", () => {
    const s = setup();
    expect(s.tool.approvalNote!({ ...base, tools: ["read_file"] }, s.ctx)).not.toMatch(/APPROVING GRANTS/);
  });
  it("ceiling: never allow-all (lowered to manual); auto-edit is an explicit grant", async () => {
    const s = setup();
    await s.tool.run({ ...base, permissionCeiling: "allow-all" }, s.ctx);
    expect(s.agents.get(s.cwd, "code-reviewer")!.ceiling).toBe("manual");
    const s2 = setup();
    const a = { ...base, permissionCeiling: "auto-edit" };
    expect(s2.tool.riskFor!(a, s2.ctx)).toBe("external");
    expect(s2.tool.approvalNote!(a, s2.ctx)).toMatch(/auto-edit/);
    await s2.tool.run(a, s2.ctx);
    expect(s2.agents.get(s2.cwd, "code-reviewer")!.ceiling).toBe("auto-edit");
  });
  it("refuses to overwrite an existing agent", async () => {
    const s = setup();
    await s.tool.run({ ...base }, s.ctx);
    const f = join(s.cwd, ".coatcard", "agents", "code-reviewer.md");
    const before = readFileSync(f, "utf8");
    await expect(s.tool.run({ ...base, instructions: "different" }, s.ctx)).rejects.toThrow(/already exists/);
    expect(readFileSync(f, "utf8")).toBe(before);
  });
  it("is blocked in plan mode (permission layer and direct run) and works once the mode changes", async () => {
    const s = setup("plan");
    const perms = new Permissions(async () => "allow", ["read"], { modes: s.modes, cwd: s.cwd });
    const out = await perms.decide(s.tool, base, undefined, s.ctx);
    expect(out).toMatchObject({ allowed: false, blocked: expect.stringMatching(/Plan mode/) });
    await expect(s.tool.run({ ...base }, s.ctx)).rejects.toThrow(/Plan mode/);
    expect(existsSync(join(s.cwd, ".coatcard", "agents"))).toBe(false);
    s.modes.set("manual");
    await expect(s.tool.run({ ...base }, s.ctx)).resolves.toMatch(/Created/);
  });
  it("permission matrix: manual and auto-edit ask; allow-all auto only inside the workspace; broader tools always ask", () => {
    const mk = (mode: string) => { const s = setup(mode); return { s, p: new Permissions(async () => "deny", ["read"], { modes: s.modes, cwd: s.cwd }) }; };
    for (const mode of ["manual", "auto-edit"]) { const { s, p } = mk(mode); expect(p.needsApproval(s.tool, base, s.ctx)).toBe(true); }
    const { s, p } = mk("allow-all");
    expect(p.needsApproval(s.tool, base, s.ctx)).toBe(false);
    expect(p.needsApproval(s.tool, { ...base, scope: "user" }, s.ctx)).toBe(true);
    expect(p.needsApproval(s.tool, { ...base, tools: ["bash"] }, s.ctx)).toBe(true);
  });
  it("rejects bad names (traversal, case, empty), extra keys and size overflows at the schema", () => {
    const s = setup();
    for (const name of ["../evil", "a/b", "A", "", "x".repeat(65), "a.b", "..\\x"]) expect(s.tool.schema.safeParse({ ...base, name }).success).toBe(false);
    expect(s.tool.schema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(s.tool.schema.safeParse({ ...base, scope: "global" }).success).toBe(false);
    expect(s.tool.schema.safeParse({ ...base, instructions: "x".repeat(16 * 1024 + 1) }).success).toBe(false);
    expect(s.tool.schema.safeParse({ ...base, description: "d".repeat(601) }).success).toBe(false);
    expect(s.tool.schema.safeParse({ ...base, tools: Array(61).fill("a") }).success).toBe(false);
  });
  it("rejects a description over the agent limit and a body over 16 KB in bytes", async () => {
    const s = setup();
    await expect(s.tool.run({ ...base, description: "d".repeat(400) }, s.ctx)).rejects.toThrow(/Invalid agent/);
    await expect(s.tool.run({ ...base, instructions: "é".repeat(9000) }, s.ctx)).rejects.toThrow(/Invalid agent/);
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "code-reviewer.md"))).toBe(false);
  });
  it("refuses secret-looking instructions and never echoes them in the approval note", async () => {
    const s = setup();
    const key = "AIza" + "a".repeat(30);
    await expect(s.tool.run({ ...base, instructions: `Use key ${key} for calls` }, s.ctx)).rejects.toThrow(/secret/);
    expect(s.tool.approvalNote!({ ...base, instructions: `Use key ${key}` }, s.ctx)).not.toContain(key);
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "code-reviewer.md"))).toBe(false);
  });
});
