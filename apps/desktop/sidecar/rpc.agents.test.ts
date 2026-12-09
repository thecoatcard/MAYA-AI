import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager, MemoryStore, ModeController, ToolRegistry, type Message, type ModelProvider, type ToolInfo } from "@coatcard/core";
import { Rpc, type Deps } from "./rpc.js";
import { toolInfos } from "./agents.js";
import { Workspace } from "./workspace.js";
import { z } from "zod";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-rpcag-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

const TOOLS: ToolInfo[] = [
  { name: "read_file", risk: "read", description: "Read a file" }, { name: "grep", risk: "read", description: "Search" },
  { name: "write_file", risk: "write", description: "Write a file" }, { name: "bash", risk: "write", description: "Run a command" },
];
const proposal = { name: "pr-reviewer", description: "Reviews PRs", tools: ["read_file", "write_file", "bash"], permissionCeiling: "auto-edit", body: "Review PRs." };
const model: ModelProvider = { generate: async () => ({ role: "model", parts: [{ type: "text", text: JSON.stringify(proposal) }] }) as Message };

function setup() {
  const cwd = tmp(), userDir = tmp();
  const agents = new AgentManager({ userDir, ttlMs: 0 });
  const deps: Deps = {
    modes: new ModeController("manual"), workspace: new Workspace({ cwd }), userMemory: new MemoryStore(tmp()), agents,
    agentModel: () => model, agentTools: () => TOOLS,
    makeAgent: () => { throw new Error("not used"); }, startVoice: async () => { throw new Error("not used"); },
  };
  const rpc = new Rpc(deps, () => {});
  const call = async (method: string, params: unknown = {}) => {
    const r = await rpc.handle({ id: 1, method, params });
    if (r.error) throw new Error(r.error);
    return r.result as any;
  };
  return { cwd, userDir, call, rpc };
}
const save = (o: object = {}) => ({ name: "rev", description: "Reviews.", tools: ["read_file"], ceiling: "plan", body: "Review.", scope: "project", ...o });

describe("agents.* RPC", () => {
  it("tools lists names/risk/description (spawn_agent never offered)", async () => {
    const s = setup();
    expect((await s.call("agents.tools")).tools).toEqual(TOOLS);
    const reg = new ToolRegistry([
      { name: "spawn_agent", description: "x", risk: "read", schema: z.object({}), run: async () => "" },
      { name: "b", description: "  two\nlines ", risk: "write", schema: z.object({}), run: async () => "" },
      { name: "a", description: "d", risk: "read", schema: z.object({}), run: async () => "" },
    ]);
    expect(toolInfos(reg)).toEqual([{ name: "a", risk: "read", description: "d" }, { name: "b", risk: "write", description: "two lines" }]);
  });
  it("save (project, no enable) -> list shows disabled -> enable pins -> get -> disable", async () => {
    const s = setup();
    const r = await s.call("agents.save", save());
    expect(r.agent).toMatchObject({ name: "rev", status: "disabled", scope: "project" });
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "rev.md"))).toBe(true);
    const l = await s.call("agents.list");
    expect(l.agents).toHaveLength(1);
    expect(l.limits.body).toBe(16384);
    const g = await s.call("agents.get", { name: "rev" });
    expect(g.agent.body).toContain("Review.");
    expect(g.file).toContain("permissionCeiling: plan");
    await expect(s.call("agents.enable", { name: "rev", sha256: "0".repeat(64) })).rejects.toThrow(/changed/);
    expect((await s.call("agents.enable", { name: "rev", sha256: g.agent.sha256 })).agent.status).toBe("enabled");
    expect((await s.call("agents.disable", { name: "rev" })).agent.status).toBe("disabled");
  });
  it("save with enable:true pins; overwrite needs overwrite:true", async () => {
    const s = setup();
    expect((await s.call("agents.save", save({ enable: true }))).agent.status).toBe("enabled");
    await expect(s.call("agents.save", save())).rejects.toThrow(/already exists/);
    expect((await s.call("agents.save", save({ overwrite: true, enable: true, body: "v2" }))).agent.status).toBe("enabled");
  });
  it("save validates: traversal names, allow-all ceiling, unknown keys, oversized body", async () => {
    const s = setup();
    for (const bad of [save({ name: "../x" }), save({ ceiling: "allow-all" }), save({ extra: 1 }), save({ body: "x".repeat(40_000) }), save({ scope: "both" }), save({ body: "   " })])
      await expect(s.call("agents.save", bad)).rejects.toThrow();
    expect(existsSync(join(s.cwd, ".coatcard", "agents"))).toBe(false);
  });
  it("generate returns a clamped draft (read-only unless granted), writes nothing", async () => {
    const s = setup();
    const g = await s.call("agents.generate", { description: "review prs" });
    expect(g.draft.tools).toEqual(["read_file"]);
    expect(g.draft.ceiling).toBe("manual");
    expect(g.requestedNotGranted).toEqual(expect.arrayContaining(["write_file", "bash"]));
    expect(g.file).toContain("name: pr-reviewer");
    expect(existsSync(join(s.cwd, ".coatcard", "agents"))).toBe(false);
    const g2 = await s.call("agents.generate", { description: "review prs", grant: ["write_file"], ceiling: "auto-edit" });
    expect(g2.draft.tools).toEqual(["read_file", "write_file"]);
    expect(g2.draft.ceiling).toBe("auto-edit");
    await expect(s.call("agents.generate", { description: "" })).rejects.toThrow();
    await expect(s.call("agents.generate", { description: "x", grant: ["bad name"] })).rejects.toThrow();
  });
  it("delete moves the file to .coatcard/trash and forgets its pin", async () => {
    const s = setup();
    await s.call("agents.save", save({ enable: true }));
    const r = await s.call("agents.delete", { name: "rev" });
    expect(r).toMatchObject({ ok: true, method: "coatcard-trash" });
    expect(r.trashPath).toMatch(/^\.coatcard\/trash\/.*agent-project-rev\.md$/);
    expect(existsSync(join(s.cwd, r.trashPath))).toBe(true);
    expect(existsSync(join(s.cwd, ".coatcard", "agents", "rev.md"))).toBe(false);
    expect((await s.call("agents.list")).agents).toHaveLength(0);
    // saving again starts disabled: the old pin is gone
    expect((await s.call("agents.save", save())).agent.status).toBe("disabled");
    await expect(s.call("agents.delete", { name: "nope" })).rejects.toThrow(/Unknown agent/);
    expect(readdirSync(join(s.cwd, ".coatcard", "trash")).length).toBe(2);
  });
  it("user scope save is enabled and lives in the user dir; project shadows it", async () => {
    const s = setup();
    const u = await s.call("agents.save", save({ scope: "user" }));
    expect(u.agent).toMatchObject({ scope: "user", status: "enabled" });
    expect(existsSync(join(s.userDir, "agents", "rev.md"))).toBe(true);
    await s.call("agents.save", save({ body: "project one" }));
    const l = (await s.call("agents.list")).agents;
    expect(l.find((a: any) => a.scope === "user").status).toBe("shadowed");
  });
  it("generate without a model reports a friendly error", async () => {
    const s = setup();
    (s.rpc as any).deps.agentModel = undefined;
    await expect(s.call("agents.generate", { description: "x" })).rejects.toThrow(/No model/);
  });
});
