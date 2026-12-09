import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillManager } from "@coatcard/core";
import { invokeSkill, skillsCommand } from "./skillsCmd.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-clisk-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

function setup() {
  const cwd = tmp(), home = tmp(), userDir = tmp();
  const mgr = new SkillManager({ home, userDir, ttlMs: 0 });
  const put = (root: string, name: string, desc = `Does ${name}.`) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nDo the ${name} thing.\n`); };
  return { cwd, mgr, put, proj: join(cwd, ".coatcard", "skills"), user: join(userDir, "skills") };
}

describe("/skills command", () => {
  it("lists, shows, and asks before enabling a project skill", async () => {
    const s = setup();
    s.put(s.proj, "p1");
    s.put(s.user, "u1");
    const io = (answer: boolean, asked: string[] = []) => ({ mgr: s.mgr, cwd: s.cwd, confirm: async (q: string) => { asked.push(q); return answer; } });
    const list = (await skillsCommand("", io(false))).join("\n");
    expect(list).toMatch(/\[off\] p1/);
    expect(list).toMatch(/\[on \] u1/);
    expect(list).toMatch(/off until you review/);
    const asked: string[] = [];
    expect(await skillsCommand("enable p1", io(false, asked))).toEqual(["  not enabled"]);
    expect(asked[0]).toMatch(/Review project skill "p1"/);
    expect(s.mgr.get(s.cwd, "p1")!.status).toBe("disabled");
    expect((await skillsCommand("enable p1", io(true))).join()).toMatch(/enabled p1/);
    expect(s.mgr.get(s.cwd, "p1")!.status).toBe("enabled");
    expect((await skillsCommand("disable p1", io(true))).join()).toMatch(/disabled p1/);
    expect((await skillsCommand("show u1", io(true))).join("\n")).toMatch(/Do the u1 thing/);
    expect((await skillsCommand("enable ghost", io(true))).join()).toMatch(/Unknown skill/);
  });
  it("user skills enable without a prompt", async () => {
    const s = setup();
    s.put(s.user, "u2");
    s.mgr.disable(s.cwd, "u2");
    let asked = 0;
    await skillsCommand("enable u2", { mgr: s.mgr, cwd: s.cwd, confirm: async () => { asked++; return false; } });
    expect(asked).toBe(0);
    expect(s.mgr.get(s.cwd, "u2")!.status).toBe("enabled");
  });
  it("/skill <name> frames the body as untrusted and honours user-invocable", () => {
    const s = setup();
    s.put(s.user, "u3");
    const r = invokeSkill("u3 on the README", s.mgr, s.cwd);
    expect(r.send).toMatch(/Untrusted skill content/);
    expect(r.send).toMatch(/on the README/);
    expect(invokeSkill("nope", s.mgr, s.cwd).error).toMatch(/Unknown/);
  });
});
