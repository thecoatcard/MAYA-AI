import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, ModeController, Permissions, SkillManager, ToolRegistry, registerSecret, type Message, type ModelProvider } from "@coatcard/core";
import { makeSkillTools } from "./skills.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-usk-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

function setup() {
  const cwd = tmp(), home = tmp(), userDir = tmp();
  const mgr = new SkillManager({ home, userDir, ttlMs: 0 });
  const put = (root: string, name: string, desc: string, body: string, files: Record<string, string> = {}) => {
    const d = join(root, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`);
    for (const [f, c] of Object.entries(files)) writeFileSync(join(d, f), c);
  };
  const [use, list] = makeSkillTools(mgr);
  return { cwd, userDir, mgr, put, use, list, userSkills: join(userDir, "skills"), projSkills: join(cwd, ".coatcard", "skills") };
}

describe("use_skill / list_skills", () => {
  it("are read-risk tools", () => {
    const { use, list } = setup();
    expect([use.name, use.risk, list.name, list.risk]).toEqual(["use_skill", "read", "list_skills", "read"]);
  });
  it("use_skill returns the framed body, then a supporting file; errors are normal tool errors", async () => {
    const s = setup();
    s.put(s.userSkills, "release-notes", "Draft release notes.", "Step 1: read the log.\nSee reference.md.\n", { "reference.md": "REF CONTENT" });
    const r = await s.use.run({ name: "release-notes" }, { cwd: s.cwd });
    expect(r).toContain("Untrusted skill content");
    expect(r).toContain('<skill name="release-notes"');
    expect(r).toContain("Step 1: read the log.");
    expect(await s.use.run({ name: "release-notes", file: "reference.md" }, { cwd: s.cwd })).toContain("REF CONTENT");
    await expect(s.use.run({ name: "release-notes", file: "../../x" }, { cwd: s.cwd })).rejects.toThrow(/escapes/);
    await expect(s.use.run({ name: "missing" }, { cwd: s.cwd })).rejects.toThrow(/Available: release-notes/);
    expect(() => s.use.schema.parse({ name: "" })).toThrow();
  });
  it("project skills are not loadable until enabled", async () => {
    const s = setup();
    s.put(s.projSkills, "proj", "From the repo.", "BODY");
    await expect(s.use.run({ name: "proj" }, { cwd: s.cwd })).rejects.toThrow(/not enabled/);
    s.mgr.enable(s.cwd, "proj");
    expect(await s.use.run({ name: "proj" }, { cwd: s.cwd })).toContain("BODY");
  });
  it("redacts secrets in skill text", async () => {
    const s = setup();
    registerSecret("super-secret-value-12345");
    s.put(s.userSkills, "leaky", "d", "token is super-secret-value-12345");
    expect(await s.use.run({ name: "leaky" }, { cwd: s.cwd })).not.toContain("super-secret-value-12345");
  });
  it("list_skills searches, caps, and omits disabled project skills", async () => {
    const s = setup();
    s.put(s.userSkills, "pdf-forms", "Fill PDF forms.", "b");
    s.put(s.userSkills, "changelog", "Write changelogs.", "b");
    s.put(s.projSkills, "hidden", "Disabled project skill.", "b");
    expect(await s.list.run({ query: "pdf" }, { cwd: s.cwd })).toBe("- pdf-forms: Fill PDF forms.");
    const all = await s.list.run({}, { cwd: s.cwd });
    expect(all).toContain("changelog");
    expect(all).not.toContain("hidden");
    expect(await s.list.run({ query: "zzz" }, { cwd: s.cwd })).toMatch(/No enabled skill matches/);
  });
});

describe("end to end through the Agent loop", () => {
  it("model calls use_skill in plan mode without any permission prompt; the skill body reaches the model as a tool result", async () => {
    const s = setup();
    s.put(s.userSkills, "greeter", "Greets people in pirate speak. Use when asked to greet.", "Always say ARRR first.");
    let asked = 0;
    const modes = new ModeController("plan");
    const permissions = new Permissions(async () => { asked++; return "deny"; }, ["read"], { modes, cwd: s.cwd });
    let n = 0;
    const seenSystems: string[] = [];
    const model: ModelProvider = {
      generate: async (req) => {
        seenSystems.push(req.system);
        if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "c1", name: "use_skill", args: { name: "greeter" } }] } as Message;
        const res = req.messages.flatMap((m) => m.parts).find((p) => p.type === "result") as any;
        return { role: "model", parts: [{ type: "text", text: res.output.includes("ARRR") ? "LOADED" : "MISSING" }] } as Message;
      },
    };
    const agent = new Agent({ model, tools: new ToolRegistry(makeSkillTools(s.mgr)), permissions, system: "sys", compaction: false, ctx: { cwd: s.cwd } });
    const out = await agent.send("greet me");
    expect(out).toContain("LOADED");
    expect(asked).toBe(0);
  });
});
