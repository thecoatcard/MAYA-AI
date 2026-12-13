import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager, MemoryStore, ModeController, SkillManager } from "@coatcard/core";
import { Rpc, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-rpcmn-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });

function setup() {
  const cwd = tmp(), home = tmp(), userDir = tmp();
  const sent: string[] = [];
  const events: { event: string; data: any }[] = [];
  const modes = new ModeController("manual");
  const deps: Deps = {
    modes,
    workspace: new Workspace({ cwd }),
    userMemory: new MemoryStore(tmp()),
    skills: new SkillManager({ home, userDir, ttlMs: 0 }),
    agents: new AgentManager({ home, userDir, ttlMs: 0 }),
    makeAgent: () => ({ history: [], async send(t: string) { sent.push(t); return "ok"; } }),
    startVoice: async () => { throw new Error("not used"); },
  };
  const rpc = new Rpc(deps, (event: string, data: any) => events.push({ event, data }));
  const call = async (method: string, params: unknown = {}) => {
    const r = await rpc.handle({ id: 1, method, params });
    if (r.error) throw new Error(r.error);
    return r.result as any;
  };
  const w = (rel: string, content: string) => { mkdirSync(join(cwd, rel, ".."), { recursive: true }); writeFileSync(join(cwd, rel), content); };
  const done = async () => { for (let i = 0; i < 100 && !events.some((e) => e.event === "chat.done"); i++) await new Promise((r) => setTimeout(r, 10)); };
  return { cwd, userDir, call, sent, events, w, modes, done };
}

describe("suggest.* / commands.expand RPC", () => {
  it("suggest.mentions lists files and dirs, validates params", async () => {
    const s = setup();
    s.w("src/a.ts", "x"); s.w("src/lib/b.ts", "y");
    const r = await s.call("suggest.mentions", { query: "a.ts" });
    expect(r.items[0]).toMatchObject({ kind: "file", label: "src/a.ts", insertText: "@src/a.ts" });
    expect(typeof r.items[0].score).toBe("number");
    const d = await s.call("suggest.mentions", { query: "lib" });
    expect(d.items[0]).toMatchObject({ kind: "dir", label: "src/lib/" });
    await expect(s.call("suggest.mentions", { query: 1 })).rejects.toThrow(/invalid params/);
    await expect(s.call("suggest.mentions", { query: "x", limit: 0 })).rejects.toThrow(/invalid params/);
    await expect(s.call("suggest.mentions", { query: "x", extra: 1 })).rejects.toThrow(/invalid params/);
  });
  it("suggest.commands lists desktop built-ins and custom commands", async () => {
    const s = setup();
    s.w(".coatcard/commands/frontend/component.md", "---\ndescription: New component\nargument-hint: <name>\n---\nMake $1");
    const r = await s.call("suggest.commands", { query: "" });
    const names = r.items.map((i: any) => i.name);
    expect(names).toEqual(expect.arrayContaining(["mode", "clear", "frontend:component"]));
    expect(names).not.toContain("memory");
    expect(r.items.find((i: any) => i.name === "frontend:component")).toMatchObject({ kind: "command", description: "New component", argumentHint: "<name>", source: "project" });
    const f = await s.call("suggest.commands", { query: "comp" });
    expect(f.items[0].name).toBe("frontend:component");
  });
  it("commands.expand substitutes arguments; unknown and bad names are errors", async () => {
    const s = setup();
    s.w(".coatcard/commands/review.md", "Review $ARGUMENTS @src/a.ts");
    s.w("src/a.ts", "const a = 1;");
    const r = await s.call("commands.expand", { name: "review", args: "now" });
    expect(r.prompt).toContain("Review now");
    expect(r.prompt).toContain('<file path="src/a.ts"');
    expect(r.mentions[0]).toMatchObject({ kind: "file", status: "attached" });
    await expect(s.call("commands.expand", { name: "nope" })).rejects.toThrow(/unknown command/);
    await expect(s.call("commands.expand", { name: "../x" })).rejects.toThrow(/invalid params/);
  });
});

describe("chat.send with mentions and slash commands", () => {
  it("expands @file server-side and echoes chips + notices", async () => {
    const s = setup();
    s.w("src/a.ts", "export const a = 1;");
    await s.call("chat.send", { text: "explain @src/a.ts and @missing/x.ts" });
    await s.done();
    expect(s.sent[0]).toContain("explain @src/a.ts");
    expect(s.sent[0]).toContain("export const a = 1;");
    const u = s.events.find((e) => e.event === "chat.user")!.data;
    expect(u.text).toBe("explain @src/a.ts and @missing/x.ts");
    expect(u.mentions.map((m: any) => [m.path, m.status])).toEqual([["src/a.ts", "attached"], ["missing/x.ts", "missing"]]);
    expect(s.events.some((e) => e.event === "notice" && /missing/.test(e.data.message))).toBe(true);
  });
  it("refuses secret files with a visible notice", async () => {
    const s = setup();
    s.w(".env", "GEMINI_API_KEY=supersecretvalue123");
    await s.call("chat.send", { text: "read @.env" });
    await s.done();
    expect(s.sent[0]).not.toContain("supersecretvalue123");
    expect(s.events.find((e) => e.event === "chat.user")!.data.mentions[0].status).toBe("refused");
  });
  it("/mode plan switches mode without an agent turn; allow-all is refused", async () => {
    const s = setup();
    const r = await s.call("chat.send", { text: "/mode plan" });
    expect(r.command).toMatchObject({ name: "mode", ok: true });
    expect(s.modes.get()).toBe("plan");
    expect(s.sent).toHaveLength(0);
    expect(s.events.some((e) => e.event === "chat.done")).toBe(true);
    const r2 = await s.call("chat.send", { text: "/mode allow-all" });
    expect(r2.command.ok).toBe(false);
    expect(s.modes.get()).toBe("plan");
  });
  it("does not expose or forward discontinued file recovery commands", async () => {
    const s = setup();
    for (const name of ["undo", "checkpoints"]) {
      const r = await s.call("chat.send", { text: "/" + name });
      expect(r.command).toMatchObject({ name, ok: false, message: "This command is no longer available." });
    }
    expect(s.sent).toHaveLength(0);
  });
  it("custom command runs as a prompt; unknown /x passes through as text", async () => {
    const s = setup();
    s.w(".coatcard/commands/ship.md", "Ship $1 now. !`git status`");
    await s.call("chat.send", { text: "/ship v2" });
    await s.done();
    expect(s.sent[0]).toContain("Ship v2 now.");
    expect(s.sent[0]).toContain("have NOT been run");
    s.events.length = 0;
    await s.call("chat.send", { text: "/whatever hi" });
    await s.done();
    expect(s.sent[1]).toBe("/whatever hi");
  });
});
