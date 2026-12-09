import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager, clampProposal, type ToolInfo } from "@coatcard/core";
import { agentsCommand, invokeAgent } from "./agentsCmd.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-cliag-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

function setup() {
  const cwd = tmp(), userDir = tmp();
  const mgr = new AgentManager({ userDir, ttlMs: 0 });
  const put = (dir: string, name: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: Does ${name}.\n---\nDo the ${name} thing.\n`); };
  return { cwd, userDir, mgr, put, proj: join(cwd, ".coatcard", "agents"), user: join(userDir, "agents") };
}

describe("/agents command", () => {
  it("lists, shows, asks before enabling a project agent, disables", async () => {
    const s = setup();
    s.put(s.proj, "p1");
    s.put(s.user, "u1");
    const asked: string[] = [];
    const io = (answer: boolean) => ({ mgr: s.mgr, cwd: s.cwd, confirm: async (q: string) => { asked.push(q); return answer; }, prompt: async () => null });
    const list = (await agentsCommand("", io(false))).join("\n");
    expect(list).toMatch(/\[off\] p1 {2}\(project\)/);
    expect(list).toMatch(/\[on \] u1 {2}\(user\)/);
    expect(list).toMatch(/disabled until|off until/);
    expect((await agentsCommand("show p1", io(false))).join("\n")).toContain("Do the p1 thing.");
    expect(await agentsCommand("enable p1", io(false))).toEqual(["  not enabled"]);
    expect(s.mgr.get(s.cwd, "p1")!.status).toBe("disabled");
    expect(asked[0]).toMatch(/Review project agent "p1"/);
    expect((await agentsCommand("enable p1", io(true)))[0]).toMatch(/enabled p1/);
    expect(s.mgr.get(s.cwd, "p1")!.status).toBe("enabled");
    expect((await agentsCommand("disable u1", io(true)))[0]).toMatch(/disabled u1/);
    expect((await agentsCommand("show nope", io(true)))[0]).toMatch(/Unknown agent/);
    expect((await agentsCommand("rescan", io(true)))[0]).toMatch(/rescanned: 2/);
  });
  it("/agents new: generated draft is read-only until the user grants; saves to the chosen scope", async () => {
    const s = setup();
    const tools: ToolInfo[] = [{ name: "read_file", risk: "read", description: "" }, { name: "write_file", risk: "write", description: "" }];
    const generate = async () => clampProposal({ name: "fixer", description: "Fixes things", tools: ["read_file", "write_file"], body: "Fix." }, tools);
    const answers = ["make a fixer", "write_file", "u"];
    const out = (await agentsCommand("new", { mgr: s.mgr, cwd: s.cwd, confirm: async () => true, prompt: async () => answers.shift() ?? null, generate })).join("\n");
    expect(out).toMatch(/asked for: write_file/);
    expect(out).toMatch(/saved .*fixer\.md \(enabled\)/);
    expect(s.mgr.load(s.cwd, "fixer").tools).toEqual(["read_file", "write_file"]);
    // without a grant the write tool is not included
    const a2 = ["again", "", "p"];
    const g2 = async () => clampProposal({ name: "fixer2", description: "d", tools: ["read_file", "write_file"], body: "b" }, tools);
    await agentsCommand("new", { mgr: s.mgr, cwd: s.cwd, confirm: async () => false, prompt: async () => a2.shift() ?? null, generate: g2 });
    expect(existsSync(join(s.proj, "fixer2.md"))).toBe(true);
    expect(s.mgr.get(s.cwd, "fixer2")).toMatchObject({ tools: ["read_file"], status: "disabled" });
  });
  it("/agent <name> <task> asks the model to call spawn_agent; refuses unknown or disabled agents", () => {
    const s = setup();
    s.put(s.user, "rev");
    s.put(s.proj, "p");
    expect(invokeAgent("rev check the diff", s.mgr, s.cwd).send).toMatch(/spawn_agent tool with agent="rev"[\s\S]*check the diff/);
    expect(invokeAgent("p x", s.mgr, s.cwd).error).toMatch(/not enabled/);
    expect(invokeAgent("zzz x", s.mgr, s.cwd).error).toMatch(/unknown agent/);
    expect(invokeAgent("rev", s.mgr, s.cwd).error).toMatch(/usage/);
  });
});
