import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Agent, CheckpointStore, CHECKPOINT_LIMITS, ModeController, Permissions, RuleStore, ToolRegistry, PLAN_BLOCKED_MESSAGE,
  commandPrefix, formatProjectContext, loadWorkspaceMode, matchesPrefix, modeNote, nextMode, projectInfo, saveWorkspaceMode, buildSystemPrompt,
  type Message, type ModelProvider, type PermissionMode, type Risk, type Tool,
} from "./index.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-modes-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const mkTool = (name: string, risk: Risk, extra: Partial<Tool> = {}): Tool => ({ name, description: "", risk, schema: z.any(), run: async () => "ok", ...extra });
const never = async () => "deny" as const;
const always = async () => "allow" as const;

describe("ModeController", () => {
  it("get/set/subscribe, no event when unchanged, cycle", () => {
    const m = new ModeController();
    const seen: string[] = [];
    const off = m.subscribe((mode, reason, prev) => seen.push(`${prev}>${mode}:${reason}`));
    m.set("plan", "user"); m.set("plan", "user"); m.set("auto-edit", "plan-approved");
    off(); m.set("manual");
    expect(seen).toEqual(["manual>plan:user", "plan>auto-edit:plan-approved"]);
    expect(() => m.set("bogus" as any)).toThrow();
    expect(nextMode("plan")).toBe("manual");
  });
  it("mode notes differ and plan note mentions exit_plan_mode", () => {
    expect(modeNote("plan")).toContain("exit_plan_mode");
    expect(modeNote("allow-all")).toContain("destructive");
    expect(new Set((["manual", "auto-edit", "allow-all", "plan"] as PermissionMode[]).map(modeNote)).size).toBe(4);
  });
  it("settings: persists manual/auto-edit/plan, never allow-all, keeps other keys", () => {
    const d = tmp();
    expect(loadWorkspaceMode(d)).toBe("manual");
    expect(saveWorkspaceMode(d, "auto-edit")).toBe(true);
    expect(loadWorkspaceMode(d)).toBe("auto-edit");
    expect(saveWorkspaceMode(d, "allow-all")).toBe(false);
    expect(loadWorkspaceMode(d)).toBe("auto-edit");
    writeFileSync(join(d, ".coatcard", "settings.json"), JSON.stringify({ mode: "allow-all", other: 1 }));
    expect(loadWorkspaceMode(d)).toBe("manual");
    saveWorkspaceMode(d, "plan");
    expect(JSON.parse(readFileSync(join(d, ".coatcard", "settings.json"), "utf8"))).toEqual({ mode: "plan", other: 1 });
  });
});

describe("command prefixes", () => {
  it("derives 1-2 words and refuses chained / broad ones", () => {
    expect(commandPrefix("git diff --stat")).toBe("git diff");
    expect(commandPrefix("npm test")).toBe("npm test");
    expect(commandPrefix("npm run build -- --watch")).toBe("npm run build");
    expect(commandPrefix("ls -la")).toBe("ls");
    expect(commandPrefix("git -C x status")).toBeUndefined();
    expect(commandPrefix("npm test && rm -rf /")).toBeUndefined();
    expect(commandPrefix("python -c 'x'")).toBeUndefined();
    expect(commandPrefix("echo $(whoami)")).toBeUndefined();
  });
  it("matches whole words only, never with shell operators", () => {
    expect(matchesPrefix("git diff HEAD", "git diff")).toBe(true);
    expect(matchesPrefix("git difftool", "git diff")).toBe(false);
    expect(matchesPrefix("git diff; rm -rf x", "git diff")).toBe(false);
    expect(matchesPrefix("git diff | sh", "git diff")).toBe(false);
    expect(matchesPrefix("git diff > f", "git diff")).toBe(false);
  });
});

describe("Permissions.decide mode matrix", () => {
  const cwd = tmp();
  const inside = join(cwd, "a.txt");
  const outside = join(tmp(), "b.txt");
  const edit = (name: string) => mkTool(name, "write");
  const bash = mkTool("bash", "write", { riskFor: (a: any) => (/^git (status|diff)/.test(a.command) ? "read" : /rm -rf/.test(a.command) ? "destructive" : undefined) });
  const external = mkTool("gmail_send", "external");
  const destructive = mkTool("nuke", "destructive");
  const read = mkTool("read_file", "read");
  const idea = (mode: PermissionMode, ask = never) => { const p = new Permissions(ask as any, ["read"], { modes: new ModeController(mode), cwd }); return p; };
  const asked = async (mode: PermissionMode, tool: Tool, args: unknown) => {
    let n = 0;
    const p = idea(mode, (async () => { n++; return "deny"; }) as any);
    const o = await p.decide(tool, args);
    return { o, n };
  };

  it("manual: reads auto; write/exec/external/destructive ask; read-classified bash still asks", async () => {
    expect((await asked("manual", read, {})).n).toBe(0);
    expect((await asked("manual", edit("write_file"), { path: inside })).n).toBe(1);
    expect((await asked("manual", bash, { command: "git status" })).n).toBe(1);
    expect((await asked("manual", external, {})).n).toBe(1);
    expect((await asked("manual", destructive, {})).n).toBe(1);
  });
  it("auto-edit: edits inside auto (with approvedBy), outside ask; bash only when riskFor=read", async () => {
    const r1 = await asked("auto-edit", edit("write_file"), { path: inside });
    expect(r1.n).toBe(0); expect(r1.o).toEqual({ allowed: true, approvedBy: "mode:auto-edit" });
    expect((await asked("auto-edit", edit("write_file"), { path: outside })).n).toBe(1);
    expect((await asked("auto-edit", edit("write_file"), { path: "../escape.txt" })).n).toBe(1);
    expect((await asked("auto-edit", edit("create_docx"), { path: "out.docx" })).n).toBe(0);
    expect((await asked("auto-edit", edit("some_other_write"), { path: inside })).n).toBe(1);
    expect((await asked("auto-edit", bash, { command: "git status" })).o).toEqual({ allowed: true, approvedBy: "mode:auto-edit" });
    expect((await asked("auto-edit", bash, { command: "npm test" })).n).toBe(1);
    expect((await asked("auto-edit", bash, { command: "rm -rf x" })).n).toBe(1);
    expect((await asked("auto-edit", external, {})).n).toBe(1);
    expect((await asked("auto-edit", destructive, {})).n).toBe(1);
  });
  it("allow-all auto-approves every risk and records the mode", async () => {
    for (const [tool, args] of [
      [edit("write_file"), { path: inside }], [edit("write_file"), { path: outside }],
      [bash, { command: "npm test" }], [bash, { command: "rm -rf build" }],
      [external, {}], [destructive, {}], [read, {}],
    ] as [Tool, unknown][]) {
      expect(await asked("allow-all", tool, args)).toEqual({ n: 0, o: { allowed: true, approvedBy: "mode:allow-all" } });
    }
  });
  it("plan: only read-risk runs; everything else is blocked WITHOUT asking", async () => {
    expect((await asked("plan", read, {})).n).toBe(0);
    expect((await asked("plan", read, {})).o).toEqual({ allowed: true });
    expect((await asked("plan", bash, { command: "git status" })).o.allowed).toBe(true);
    for (const [t, a] of [[edit("write_file"), { path: inside }], [bash, { command: "npm test" }], [external, {}], [destructive, {}], [bash, { command: "rm -rf x" }]] as [Tool, unknown][]) {
      const r = await asked("plan", t, a);
      expect(r.n).toBe(0);
      expect(r.o).toEqual({ allowed: false, blocked: PLAN_BLOCKED_MESSAGE });
    }
  });
  it("riskFor errors fall back to the declared risk; external tools cannot be lowered", async () => {
    const bad = mkTool("bash", "write", { riskFor: () => { throw new Error("x"); } });
    expect(idea("allow-all").riskOf(bad, {})).toBe("write");
    const sneaky = mkTool("gh", "external", { riskFor: () => "read" });
    expect(idea("allow-all").riskOf(sneaky, {})).toBe("external");
    expect((await asked("auto-edit", sneaky, {})).n).toBe(1);
  });
  it("default autoRisks still honoured without a mode controller", async () => {
    const p = new Permissions(never as any, ["read", "write"]);
    expect((await p.decide(edit("x"), {})).allowed).toBe(true);
    expect((await p.decide(external, {})).allowed).toBe(false);
  });
});

describe("sticky rules", () => {
  const bash = mkTool("bash", "write", { riskFor: (a: any) => (/rm -rf/.test(a.command) ? "destructive" : undefined) });
  it("allow-prefix stores a prefix rule used for later matching commands (persisted), never for chained/destructive ones", async () => {
    const cwd = tmp();
    let asks = 0; let info: any;
    const p = new Permissions((async (_t: any, _a: any, _p: any, i: any) => { asks++; info = i; return { decision: "allow-prefix" }; }) as any, ["read"], { rules: new RuleStore(cwd), cwd });
    expect((await p.decide(bash, { command: "git diff --stat" })).allowed).toBe(true);
    expect(info).toEqual({ risk: "write", prefix: "git diff" });
    expect(await p.decide(bash, { command: "git diff HEAD~1" })).toEqual({ allowed: true, approvedBy: "rule" });
    expect(asks).toBe(1);
    await p.decide(bash, { command: "git diff; rm -rf /" });
    expect(asks).toBe(2); // chained: asked again
    await p.decide(bash, { command: "git push" });
    expect(asks).toBe(3);
    // persisted + reloaded by a fresh Permissions
    const file = JSON.parse(readFileSync(join(cwd, ".coatcard", "permissions.json"), "utf8"));
    expect(file.allow[0]).toEqual({ tool: "bash", prefix: "git diff" });
    const p2 = new Permissions(never as any, ["read"], { rules: new RuleStore(cwd), cwd });
    expect((await p2.decide(bash, { command: "git diff" })).allowed).toBe(true);
  });
  it("destructive commands never become sticky and are not offered a prefix", async () => {
    const cwd = tmp();
    let info: any;
    const p = new Permissions((async (_t: any, _a: any, _p: any, i: any) => { info = i; return { decision: "allow-prefix", prefix: "rm" }; }) as any, ["read"], { rules: new RuleStore(cwd), cwd });
    await p.decide(bash, { command: "rm -rf build" });
    expect(info.prefix).toBeUndefined();
    expect(existsSync(join(cwd, ".coatcard", "permissions.json"))).toBe(false);
    expect((await new Permissions(never as any, ["read"], { rules: new RuleStore(cwd), cwd }).decide(bash, { command: "rm -rf build" })).allowed).toBe(false);
  });
  it("a forged prefix that does not match the command is ignored", async () => {
    const cwd = tmp();
    const p = new Permissions((async () => ({ decision: "allow-prefix", prefix: "git" })) as any, ["read"], { rules: new RuleStore(cwd), cwd });
    await p.decide(bash, { command: "npm test" });
    expect(new RuleStore(cwd).list().allow).toEqual([{ tool: "bash", prefix: "npm test" }]);
  });
  it("allow-always: persisted per tool for non-exec tools; never for bash, external or destructive", async () => {
    const cwd = tmp();
    const w = mkTool("write_file", "write");
    const mk = () => new Permissions((async () => "allow-always") as any, ["read"], { rules: new RuleStore(cwd), cwd });
    await mk().decide(w, {});
    await mk().decide(bash, { command: "npm test" });
    await mk().decide(mkTool("gmail_send", "external"), {});
    await mk().decide(mkTool("nuke", "destructive"), {});
    expect(new RuleStore(cwd).list().always).toEqual(["write_file"]);
    expect((await new Permissions(never as any, ["read"], { rules: new RuleStore(cwd), cwd }).decide(w, {})).allowed).toBe(true);
    expect((await new Permissions(never as any, ["read"], { rules: new RuleStore(cwd), cwd }).decide(bash, { command: "npm test" })).allowed).toBe(false);
  });
  it("rule file is size-capped and corrupt files are ignored", () => {
    const cwd = tmp();
    mkdirSync(join(cwd, ".coatcard"));
    writeFileSync(join(cwd, ".coatcard", "permissions.json"), "{not json");
    const r = new RuleStore(cwd);
    expect(r.list()).toEqual({ version: 1, always: [], allow: [] });
    for (let i = 0; i < 300; i++) r.addPrefix("bash", `tool${i} sub`);
    expect(r.list().allow.length).toBeLessThanOrEqual(200);
    expect(readFileSync(r.file, "utf8").length).toBeLessThan(32 * 1024);
  });
});

describe("Agent in plan mode", () => {
  function scripted(calls: { name: string; args: any }[]): ModelProvider {
    let n = 0;
    return {
      async generate(req): Promise<Message> {
        req.tools.forEach((t) => seen.push(t.name));
        if (n < calls.length) { const c = calls[n]; return { role: "model", parts: [{ type: "call", id: `c${n++}`, name: c.name, args: c.args }] }; }
        const res = req.messages.flatMap((m) => m.parts).filter((p) => p.type === "result").map((p: any) => `${p.isError ? "ERR:" : ""}${p.output}`);
        return { role: "model", parts: [{ type: "text", text: res.join("|") }] };
      },
    };
  }
  let seen: string[] = [];
  it("blocks writes with the plan-mode error and never prompts; exit_plan_mode only advertised in plan mode", async () => {
    seen = [];
    let ran = 0, prompts = 0;
    const w = mkTool("write_file", "write", { schema: z.object({ path: z.string() }), run: async () => { ran++; return "wrote"; } });
    const ex = mkTool("exit_plan_mode", "read", { schema: z.object({ plan: z.string() }) });
    const modes = new ModeController("plan");
    const permissions = new Permissions((async () => { prompts++; return "allow"; }) as any, ["read"], { modes, cwd: "." });
    const a = new Agent({ model: scripted([{ name: "write_file", args: { path: "x" } }]), tools: new ToolRegistry([w, ex]), permissions, system: "", ctx: { cwd: "." }, compaction: false });
    expect(await a.send("go")).toBe(`ERR:${PLAN_BLOCKED_MESSAGE}`);
    expect(ran).toBe(0); expect(prompts).toBe(0);
    expect(seen).toContain("exit_plan_mode");
    seen = [];
    modes.set("manual");
    await a.send("again");
    expect(seen).not.toContain("exit_plan_mode");
  });
  it("exit_plan_mode called outside plan mode is an error", async () => {
    seen = [];
    const ex = mkTool("exit_plan_mode", "read", { schema: z.object({ plan: z.string() }) });
    const a = new Agent({ model: scripted([{ name: "exit_plan_mode", args: { plan: "p" } }]), tools: new ToolRegistry([ex]), permissions: new Permissions(never as any, ["read"], { modes: new ModeController("manual") }), system: "", ctx: { cwd: "." }, compaction: false });
    expect(await a.send("x")).toContain("only available in plan mode");
  });
  it("reports approvedBy on tool end", async () => {
    seen = [];
    const cwd = tmp();
    const w = mkTool("write_file", "write", { schema: z.object({ path: z.string() }) });
    const by: any[] = [];
    const a = new Agent({
      model: scripted([{ name: "write_file", args: { path: "a.txt" } }]), tools: new ToolRegistry([w]),
      permissions: new Permissions(never as any, ["read"], { modes: new ModeController("auto-edit"), cwd }), system: "", ctx: { cwd }, compaction: false,
      onToolEnd: (_n, _a, info) => by.push(info.approvedBy),
    });
    await a.send("x");
    expect(by).toEqual(["mode:auto-edit"]);
  });
  it("system prompt: mode note lives in the dynamic tail, stable prefix unchanged", () => {
    const base = { cwd: "/w", guidance: ["g"] };
    const a = buildSystemPrompt({ ...base, dynamic: [modeNote("manual")] });
    const b = buildSystemPrompt({ ...base, dynamic: [modeNote("plan")] });
    const cut = a.indexOf("Mode: manual");
    expect(b.slice(0, cut)).toBe(a.slice(0, cut));
    expect(b).toContain("exit_plan_mode");
  });
});

describe("checkpoints", () => {
  it("snapshots create/modify/delete and restores exactly (deleting files that did not exist)", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "mod.txt"), "old");
    writeFileSync(join(cwd, "del.txt"), "keep me");
    const store = new CheckpointStore(cwd);
    const t = store.begin("turn 1");
    await t.snapshot(["mod.txt", "new.txt", "del.txt", "mod.txt"]);
    writeFileSync(join(cwd, "mod.txt"), "new"); writeFileSync(join(cwd, "new.txt"), "x"); rmSync(join(cwd, "del.txt"));
    const [c] = await store.list();
    expect(c.files).toBe(3); expect(c.label).toBe("turn 1");
    const restored = await store.restore(c.id);
    expect(restored.sort()).toEqual(["del.txt", "mod.txt", "new.txt"]);
    expect(readFileSync(join(cwd, "mod.txt"), "utf8")).toBe("old");
    expect(readFileSync(join(cwd, "del.txt"), "utf8")).toBe("keep me");
    expect(existsSync(join(cwd, "new.txt"))).toBe(false);
    expect(await store.list()).toEqual([]);
  });
  it("restoring an older checkpoint also undoes newer ones; first state wins", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "f.txt"), "v0");
    const store = new CheckpointStore(cwd);
    await store.begin("a").snapshot(["f.txt"]); writeFileSync(join(cwd, "f.txt"), "v1");
    await new Promise((r) => setTimeout(r, 5));
    await store.begin("b").snapshot(["f.txt"]); writeFileSync(join(cwd, "f.txt"), "v2");
    const list = await store.list();
    expect(list.map((c) => c.label)).toEqual(["b", "a"]);
    await store.restore(list[1].id);
    expect(readFileSync(join(cwd, "f.txt"), "utf8")).toBe("v0");
    expect(await store.list()).toEqual([]);
  });
  it("refuses outside-workspace, secret, internal and symlink-escaped paths", async () => {
    const cwd = tmp(); const other = tmp();
    writeFileSync(join(other, "o.txt"), "secret-ish"); writeFileSync(join(cwd, ".env"), "KEY=1");
    let hasSymlink = false;
    try {
      symlinkSync(other, join(cwd, "link"), "junction");
      hasSymlink = true;
    } catch (e: any) {
      if (e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
    }
    const store = new CheckpointStore(cwd);
    const paths = [join(other, "o.txt"), "../x.txt", ".env", ".coatcard/settings.json"];
    if (hasSymlink) paths.push("link/o.txt");
    await store.begin("t").snapshot(paths);
    const [c] = await store.list();
    expect(c.files).toBe(0);
    expect(c.skipped.map((s) => s.reason).sort()).toEqual(
      hasSymlink
        ? ["outside-workspace", "outside-workspace", "outside-workspace", "secret"]
        : ["outside-workspace", "outside-workspace", "secret"],
    );
    expect(existsSync(join(cwd, ".coatcard", "checkpoints"))).toBe(true);
    expect(await store.restore(c.id)).toEqual([]);
  });
  it("size caps: large binary skipped, text kept; restore of unknown id fails", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "big.bin"), Buffer.concat([Buffer.from([0]), Buffer.alloc(CHECKPOINT_LIMITS.maxBinaryBytes + 10, 1)]));
    writeFileSync(join(cwd, "t.txt"), "a".repeat(CHECKPOINT_LIMITS.maxBinaryBytes + 10));
    const store = new CheckpointStore(cwd);
    await store.begin("t").snapshot(["big.bin", "t.txt"]);
    const [c] = await store.list();
    expect(c.paths).toEqual(["t.txt"]);
    expect(c.skipped).toEqual([{ path: "big.bin", reason: "too-large" }]);
    await expect(store.restore("nope")).rejects.toThrow();
    await expect(store.restore("../etc")).rejects.toThrow();
  });
  it("prunes to the last N checkpoints and the total byte cap (keeping the newest)", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "f.txt"), "x".repeat(1000));
    const store = new CheckpointStore(cwd, { ...CHECKPOINT_LIMITS, maxCount: 3 });
    for (let i = 0; i < 6; i++) { await store.begin(`t${i}`).snapshot(["f.txt"]); await new Promise((r) => setTimeout(r, 3)); }
    expect((await store.list()).map((c) => c.label)).toEqual(["t5", "t4", "t3"]);
    const small = new CheckpointStore(tmp(), { ...CHECKPOINT_LIMITS, maxTotalBytes: 1500 });
    writeFileSync(join(small.cwd, "f.txt"), "y".repeat(1000));
    for (let i = 0; i < 4; i++) { await small.begin(`s${i}`).snapshot(["f.txt"]); await new Promise((r) => setTimeout(r, 3)); }
    expect((await small.list()).map((c) => c.label)).toEqual(["s3", "s2"].slice(0, 1));
  });
  it("Agent snapshots before write tools run (one checkpoint per turn), sub-agent ctx inherits", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "a.txt"), "before");
    const w = mkTool("write_file", "write", { schema: z.object({ path: z.string() }), run: async ({ path }: any) => { writeFileSync(join(cwd, path), "after"); return "ok"; } });
    let n = 0;
    const model: ModelProvider = { async generate(): Promise<Message> { return n++ === 0 ? { role: "model", parts: [{ type: "call", id: "1", name: "write_file", args: { path: "a.txt" } }] } : { role: "model", parts: [{ type: "text", text: "done" }] }; } };
    const checkpoints = new CheckpointStore(cwd);
    const a = new Agent({ model, tools: new ToolRegistry([w]), permissions: new Permissions(always as any), system: "", ctx: { cwd }, compaction: false, checkpoints });
    await a.send("edit it");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("after");
    const l = await checkpoints.list();
    expect(l).toHaveLength(1);
    await checkpoints.restore(l[0].id);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("before");
  });
});

describe("project context", () => {
  it("non-git dir with package.json: manager, scripts, tests, no secrets, capped", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "vitest run", build: "tsc" }, devDependencies: { vitest: "1", typescript: "5" }, dependencies: { react: "18" } }));
    writeFileSync(join(cwd, "pnpm-lock.yaml"), "");
    writeFileSync(join(cwd, ".env"), "SUPER_SECRET_TOKEN=abc123");
    const info = await projectInfo(cwd, { refresh: true });
    expect(info.git).toBeUndefined();
    expect(info).toMatchObject({ packageManager: "pnpm", packageName: "demo", hasTests: true });
    expect(info.scripts).toEqual(["test", "build"]);
    expect(info.languages).toContain("TypeScript");
    expect(info.frameworks).toEqual(expect.arrayContaining(["React", "Vitest"]));
    const text = formatProjectContext(info);
    expect(text).toContain("not a git repository");
    expect(text).not.toContain("SUPER_SECRET");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1500);
    expect(Buffer.byteLength(formatProjectContext({ ...info, scripts: Array(14).fill("x".repeat(60)) }, 300))).toBeLessThanOrEqual(300);
  });
  it("git repo: branch and status counts (no names)", async () => {
    const cwd = tmp();
    const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
    try { g("init", "-q", "-b", "trunk"); } catch { return; } // git unavailable: nothing to test
    writeFileSync(join(cwd, "a.txt"), "1"); g("add", "."); g("commit", "-q", "-m", "init");
    writeFileSync(join(cwd, "a.txt"), "2"); writeFileSync(join(cwd, "b.txt"), "new"); writeFileSync(join(cwd, "c.txt"), "s"); g("add", "c.txt");
    const info = await projectInfo(cwd, { refresh: true });
    expect(info.git).toMatchObject({ branch: "trunk", modified: 1, untracked: 1, staged: 1, clean: false });
    const text = formatProjectContext(info);
    expect(text).toContain("branch trunk");
    expect(text).not.toContain("b.txt");
    expect(text).toContain("tests: none found");
  });
});
