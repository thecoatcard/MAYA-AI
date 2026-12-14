import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore, ModeController, SkillManager } from "@coatcard/core";
import { Rpc, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-rpcsk-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

function setup(withBuiltin = false) {
  const cwd = tmp(), home = tmp(), userDir = tmp(), builtinDir = withBuiltin ? tmp() : undefined;
  const skills = new SkillManager({ home, userDir, builtinDir, ttlMs: 0 });
  const deps: Deps = {
    modes: new ModeController("manual"),
    workspace: new Workspace({ cwd }),
    userMemory: new MemoryStore(tmp()),
    skills,
    makeAgent: () => { throw new Error("not used"); },
    startVoice: async () => { throw new Error("not used"); },
  };
  const rpc = new Rpc(deps, () => {});
  const call = async (method: string, params: unknown = {}) => {
    const r = await rpc.handle({ id: 1, method, params });
    if (r.error) throw new Error(r.error);
    return r.result;
  };
  const put = (root: string, name: string, desc = `Does ${name}.`, body = "BODY") => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`);
  };
  return { cwd, userDir, builtinDir, call, put, proj: join(cwd, ".coatcard", "skills"), user: join(userDir, "skills") };
}

describe("skills.* RPC", () => {
  it("list/get/enable/disable round trip with hash pinning", async () => {
    const s = setup();
    s.put(s.proj, "p1");
    s.put(s.user, "u1");
    const l: any = await s.call("skills.list", {});
    expect(l.skills.map((x: any) => [x.name, x.status]).sort()).toEqual([["p1", "disabled"], ["u1", "enabled"]]);
    expect(l.roots.map((r: any) => r.source)).toEqual(["project", "project-claude", "user", "user-claude"]);
    const g: any = await s.call("skills.get", { name: "p1" });
    expect(g.skill.body).toBe("BODY");
    expect(g.skill.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(g.skill.files.map((f: any) => f.path)).toEqual(["SKILL.md"]);
    const e: any = await s.call("skills.enable", { name: "p1", sha256: g.skill.sha256 });
    expect(e).toMatchObject({ ok: true, skill: { name: "p1", status: "enabled" } });
    const d: any = await s.call("skills.disable", { name: "p1" });
    expect(d.skill.status).toBe("disabled");
  });
  it("enable refuses a stale review hash", async () => {
    const s = setup();
    s.put(s.proj, "p2");
    await expect(s.call("skills.enable", { name: "p2", sha256: "0".repeat(64) })).rejects.toThrow(/changed since it was shown/);
  });
  it("validates params (zod): bad names, extra keys, bad hashes, path-like names", async () => {
    const s = setup();
    for (const [m, p] of [
      ["skills.get", { name: "../etc" }], ["skills.get", { name: "UPPER" }], ["skills.get", {}], ["skills.enable", { name: "ok", sha256: "xyz" }],
      ["skills.disable", { name: "a/b" }], ["skills.list", { refresh: "yes" }], ["skills.list", { extra: 1 }], ["skills.enable", { name: "ok", also: 1 }],
    ] as const) await expect(s.call(m, p), `${m} ${JSON.stringify(p)}`).rejects.toThrow(/invalid params/);
    await expect(s.call("skills.get", { name: "nope" })).rejects.toThrow(/Unknown skill/);
    await expect(s.call("skills.nuke", {})).rejects.toThrow(/unknown method/);
  });
  it("refresh rescans after files change", async () => {
    const s = setup();
    const l1: any = await s.call("skills.list", {});
    expect(l1.skills).toHaveLength(0);
    s.put(s.user, "late");
    const l2: any = await s.call("skills.list", { refresh: true });
    expect(l2.skills).toHaveLength(1);
  });
  it("lists builtin root/skills and flags + pins user overrides", async () => {
    const s = setup(true);
    s.put(s.builtinDir!, "docx", "Built-in DOCX");
    s.put(s.user, "docx", "User DOCX");
    const l: any = await s.call("skills.list", {});
    expect(l.roots.map((r: any) => r.source)).toEqual(["project", "project-claude", "user", "user-claude", "builtin"]);
    const userDocx = l.skills.find((x: any) => x.source === "user" && x.name === "docx");
    expect(userDocx).toMatchObject({ status: "disabled", overridesBuiltin: true });
    const g: any = await s.call("skills.get", { name: "docx", source: "builtin" });
    expect(g.skill).toMatchObject({ source: "builtin", status: "shadowed" });
    const e: any = await s.call("skills.enable", { name: "docx", sha256: userDocx.sha256 });
    expect(e.skill).toMatchObject({ source: "user", status: "enabled", overridesBuiltin: true });
  });
});
