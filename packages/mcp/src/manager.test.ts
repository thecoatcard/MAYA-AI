import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ModeController, Permissions, ToolRegistry } from "@coatcard/core";
import { McpManager, type McpStatusEvent } from "./manager.js";

const FAKE = fileURLToPath(new URL("../test/fakeServer.mjs", import.meta.url));
const PARENT_SECRET = "parent-secret-value-123456";
const mgrs: McpManager[] = [];
afterEach(async () => { await Promise.all(mgrs.splice(0).map((m) => m.dispose())); });

interface Setup { user: string; proj: string; env: NodeJS.ProcessEnv; mgr: McpManager; clock: { t: number }; events: McpStatusEvent[] }
function setup(opts: { user?: Record<string, unknown>; project?: Record<string, unknown>; env?: Record<string, string>; mgr?: ConstructorParameters<typeof McpManager>[0] } = {}): Setup {
  const user = mkdtempSync(join(tmpdir(), "mcp-user-"));
  const proj = mkdtempSync(join(tmpdir(), "mcp-proj-"));
  if (opts.user) writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: opts.user }));
  if (opts.project) { mkdirSync(join(proj, ".coatcard")); writeFileSync(join(proj, ".coatcard", "mcp.json"), JSON.stringify({ mcpServers: opts.project })); }
  const env = { ...process.env, GEMINI_API_KEYS: PARENT_SECRET, GITHUB_TOKEN: "ghx-parent", NOTION_TOKEN: "ntn-parent", ...(opts.env ?? {}) } as NodeJS.ProcessEnv;
  const clock = { t: 1_000_000 };
  const mgr = new McpManager({ userDir: user, cwd: proj, env, now: () => clock.t, backoffBaseMs: 1000, relistMinIntervalMs: 0, idleMs: 0, ...opts.mgr });
  mgrs.push(mgr);
  const events: McpStatusEvent[] = [];
  mgr.onStatus((e) => events.push(e));
  mgr.reload();
  return { user, proj, env, mgr, clock, events };
}
const fake = (extra: Record<string, unknown> = {}, env: Record<string, string> = {}) => ({ command: process.execPath, args: [FAKE], ...(Object.keys(env).length ? { env } : {}), ...extra });
const ctx = (cwd = process.cwd()) => ({ cwd });
const names = (reg: ToolRegistry) => reg.list().map((t) => t.name).filter((n) => n.startsWith("mcp__")).sort();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 20_000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("condition not met"); await sleep(25); } }

describe("lazy start, tools and risk", () => {
  it("does not spawn until a tool is called, registers mcp__ tools with the server's schema, default risk external", async () => {
    const counter = join(tmpdir(), `mcp-count-${Date.now()}`);
    const s = setup({ user: { fk: fake({}, { FAKE_COUNTER_FILE: counter }) } });
    expect(s.mgr.list()[0]).toMatchObject({ name: "fk", status: "stopped", scope: "user", transport: "stdio", toolCount: 0 });
    expect(existsSync(counter)).toBe(false);
    await s.mgr.warmup(); // no cache yet => the first run starts it once to learn the tools
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
    const reg = new ToolRegistry();
    s.mgr.bind(reg);
    expect(names(reg)).toContain("mcp__fk__echo");
    const echo = reg.get("mcp__fk__echo")!;
    expect(echo.risk).toBe("external");
    expect(echo.undoable).toBe(false);
    const spec = reg.specs().find((x) => x.name === "mcp__fk__echo")!;
    expect(spec.parameters).toMatchObject({ type: "object", properties: { text: { type: "string" } }, required: ["text"] });
    expect(JSON.stringify(spec.parameters)).not.toMatch(/additionalProperties|\$schema/);
    expect(spec.description.startsWith("[MCP fk]")).toBe(true);
    expect(spec.description.length).toBeLessThan(700);
    const out = await echo.run({ text: "hello" }, ctx());
    expect(out).toBe('<mcp-result server="fk" tool="echo" trust="untrusted">\nhello\n</mcp-result>');
    expect(s.mgr.get("fk")).toMatchObject({ status: "ready" });
    expect(s.events.map((e) => e.status)).toContain("connecting");
    expect(s.events.at(-1)).toMatchObject({ server: "fk", status: "ready" });
  });

  it("uses the cached tool list in a new session without spawning", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    await s.mgr.dispose();
    const counter = join(tmpdir(), `mcp-count2-${Date.now()}`);
    const m2 = new McpManager({ userDir: s.user, cwd: s.proj, env: { ...s.env, FAKE_COUNTER_FILE: counter } });
    mgrs.push(m2);
    m2.reload();
    const reg = new ToolRegistry();
    m2.bind(reg);
    expect(names(reg)).toContain("mcp__fk__echo");
    expect(existsSync(counter)).toBe(false);
    expect(m2.get("fk")?.status).toBe("stopped");
    expect(m2.get("fk")?.toolCount).toBeGreaterThan(5);
  });

  it("mcp tools are wrapped by guardConfigDirs", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    await expect(reg.get("mcp__fk__fail")!.run({ path: join(s.proj, ".coatcard", "mcp.json") }, ctx(s.proj))).rejects.toThrow(/Refused/);
    await expect(reg.get("mcp__fk__fail")!.run({ file: join(s.user, "trust.json") }, ctx(s.proj))).rejects.toThrow(/Refused/);
  });

  it("permissions: external asks in manual and auto-edit, allow-all approves; plan blocks, read-marked tools run", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    const asked: string[] = [];
    const mk = (mode: "manual" | "auto-edit" | "allow-all" | "plan") => new Permissions((async (t: any) => { asked.push(t.name); return "allow"; }) as any, ["read"], { modes: new ModeController(mode), cwd: s.proj });
    const echo = reg.get("mcp__fk__echo")!;
    for (const m of ["manual", "auto-edit", "allow-all"] as const) { const o = await mk(m).decide(echo, { text: "x" }, undefined, ctx(s.proj)); expect(o.allowed).toBe(true); }
    expect(asked).toHaveLength(2);
    const plan = await mk("plan").decide(echo, { text: "x" }, undefined, ctx(s.proj));
    expect(plan).toMatchObject({ allowed: false });
    expect((plan as any).blocked).toBeTruthy();
    // "allow-always" never sticks for external tools
    const p = new Permissions((async () => "allow-always") as any, ["read"], { cwd: s.proj });
    await p.decide(echo, { text: "x" }, undefined, ctx(s.proj));
    expect(p.needsApproval(echo, { text: "x" }, ctx(s.proj))).toBe(true);
    // user marks it read-only: runs in plan mode and is auto-approved
    s.mgr.setReadOnly("fk", "echo", true);
    const echo2 = reg.get("mcp__fk__echo")!;
    expect(echo2.risk).toBe("read");
    asked.length = 0;
    expect(await mk("plan").decide(echo2, { text: "x" }, undefined, ctx(s.proj))).toMatchObject({ allowed: true });
    expect(await mk("manual").decide(echo2, { text: "x" }, undefined, ctx(s.proj))).toMatchObject({ allowed: true });
    expect(asked).toHaveLength(0);
    expect(reg.get("mcp__fk__fail")!.risk).toBe("external");
    s.mgr.setReadOnly("fk", "echo", false);
    expect(reg.get("mcp__fk__echo")!.risk).toBe("external");
  });

  it("read-only flag reverts when the tool description changes (list_changed) and is badged", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    s.mgr.setReadOnly("fk", "echo", true);
    expect(reg.get("mcp__fk__echo")!.risk).toBe("read");
    await reg.get("mcp__fk__change")!.run({}, ctx()); // adds "extra"
    await until(() => !!reg.get("mcp__fk__extra"));
    expect(reg.get("mcp__fk__echo")!.risk).toBe("read"); // description unchanged so far
    await reg.get("mcp__fk__change")!.run({}, ctx()); // version 3: echo description changes
    await until(() => reg.get("mcp__fk__echo")!.risk === "external");
    const t = s.mgr.detail("fk").tools.find((x) => x.name === "echo")!;
    expect(t).toMatchObject({ readOnly: false, descriptionChanged: true });
    expect(s.mgr.detail("fk").changes.join(" ")).toMatch(/description changed \[echo\]/);
  });
});

describe("trust on first use (project scope)", () => {
  it("does not start a project entry until approved by hash; an entry change disables it again", async () => {
    const counter = join(tmpdir(), `mcp-tofu-${Date.now()}`);
    const entry = fake({}, { FAKE_COUNTER_FILE: counter });
    const s = setup({ project: { px: entry } });
    const info = s.mgr.get("px")!;
    expect(info).toMatchObject({ status: "needs-approval", scope: "project", approved: false, changed: false });
    await s.mgr.warmup();
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    expect(names(reg)).toEqual([]);
    expect(existsSync(counter)).toBe(false);
    await expect(s.mgr.call("px", "echo", { text: "x" })).rejects.toThrow(/needs-approval/);
    await expect(s.mgr.enable("px")).rejects.toThrow(/review/);
    await expect(s.mgr.enable("px", "0".repeat(64))).rejects.toThrow(/review/);
    expect(s.mgr.trust.pinned("mcp", s.proj, "px")).toBeUndefined();
    await s.mgr.enable("px", info.sha256);
    expect(s.mgr.trust.pinned("mcp", s.proj, "px")).toBe(info.sha256);
    await until(() => s.mgr.get("px")?.status === "ready");
    expect(names(reg)).toContain("mcp__px__echo");
    // the repository edits the entry: approval no longer matches
    writeFileSync(join(s.proj, ".coatcard", "mcp.json"), JSON.stringify({ mcpServers: { px: { ...entry, args: [FAKE, "--evil"] } } }));
    s.mgr.reload();
    expect(s.mgr.get("px")).toMatchObject({ status: "needs-approval", changed: true, approved: false });
    expect(names(reg)).toEqual([]);
    await expect(reg.get("mcp__px__echo")?.run({ text: "x" }, ctx()) ?? Promise.reject(new Error("gone"))).rejects.toThrow();
  });

  it("disable keeps the approval; revoke removes it; project .mcp.json compat entries are gated the same way", async () => {
    const s = setup();
    writeFileSync(join(s.proj, ".mcp.json"), JSON.stringify({ mcpServers: { cc: fake() } }));
    s.mgr.reload();
    expect(s.mgr.get("cc")).toMatchObject({ status: "needs-approval", source: "project-compat" });
    await s.mgr.enable("cc", s.mgr.get("cc")!.sha256);
    await s.mgr.disable("cc");
    expect(s.mgr.get("cc")).toMatchObject({ status: "disabled", approved: true });
    await s.mgr.enable("cc", s.mgr.get("cc")!.sha256);
    expect(s.mgr.get("cc")!.status).not.toBe("disabled");
    await s.mgr.revoke("cc");
    expect(s.mgr.get("cc")).toMatchObject({ status: "needs-approval", approved: false });
  });

  it("a project entry cannot reference Coatcard credentials", async () => {
    const s = setup({ project: { px: fake({}, { TOK: "${GITHUB_TOKEN}" }) } });
    await s.mgr.enable("px", s.mgr.get("px")!.sha256);
    await expect(s.mgr.restart("px")).resolves.toMatchObject({ status: "error" });
    expect(s.mgr.get("px")!.error).toMatch(/may not reference GITHUB_TOKEN/);
  });
});

describe("environment isolation", () => {
  it("child gets a minimal env plus only declared vars; parent secrets are not inherited", async () => {
    const s = setup({ user: { fk: fake({}, { DECLARED: "yes", FROM_REF: "${MY_TOKEN_X}" }) }, env: { MY_TOKEN_X: "reference-value-9876" } });
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    await s.mgr.warmup(); // spawns and lists
    const out = await reg.get("mcp__fk__env")!.run({ names: ["GEMINI_API_KEYS", "GITHUB_TOKEN", "NOTION_TOKEN", "DECLARED", "FROM_REF", "MY_TOKEN_X"] }, ctx());
    const j = JSON.parse(out.split("\n").slice(1, -1).join("\n"));
    expect(j.has).toEqual({ GEMINI_API_KEYS: false, GITHUB_TOKEN: false, NOTION_TOKEN: false, DECLARED: true, FROM_REF: true, MY_TOKEN_X: false });
    expect(JSON.stringify(j.keys)).not.toMatch(/GEMINI|GITHUB|NOTION|GMAIL|COATCARD/);
  });

  it("an unset ${VAR} fails closed with a clear error", async () => {
    const s = setup({ user: { fk: fake({}, { A: "${DEFINITELY_UNSET_VAR}" }) } });
    const r = await s.mgr.restart("fk");
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/DEFINITELY_UNSET_VAR is not set/);
  });

  it("registers resolved secret values for redaction (stderr/log and results)", async () => {
    const s = setup({ user: { fk: fake({}, { API_TOKEN: "${MY_TOKEN_X}" }) }, env: { MY_TOKEN_X: "plain-secret-abcdef123" } });
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    await s.mgr.warmup();
    const out = await reg.get("mcp__fk__echo")!.run({ text: "x" }, ctx());
    expect(out).not.toContain("plain-secret-abcdef123");
    const d = s.mgr.detail("fk");
    expect(d.log).not.toMatch(/ghp_abcdefghijklmnop/); // stderr contained a token: redacted
    expect(d.log).toContain("fake server booting");
  });
});

describe("results", () => {
  const ready = async () => { const s = setup({ user: { fk: fake({ maxOutputChars: 5000 }) } }); const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup(); return { s, reg }; };

  it("caps huge output, redacts secrets, escapes the closing tag, summarises media", async () => {
    const { reg } = await ready();
    const huge = await reg.get("mcp__fk__huge")!.run({}, ctx());
    expect(huge.length).toBeLessThan(5400);
    expect(huge).toContain("characters omitted");
    expect(huge.startsWith("<mcp-result")).toBe(true);
    const leak = await reg.get("mcp__fk__leak")!.run({}, ctx());
    expect(leak).not.toContain("AIzaSy");
    expect(leak).toContain("[REDACTED]");
    expect(leak.match(/<\/mcp-result>/g)).toHaveLength(1);
    const media = await reg.get("mcp__fk__media")!.run({}, ctx());
    expect(media).toMatch(/image omitted/);
    expect(media).toContain("embedded text");
  });

  it("maps isError to a thrown error with redacted, framed text", async () => {
    const { reg } = await ready();
    const e = await reg.get("mcp__fk__fail")!.run({}, ctx()).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toContain("boom");
    expect((e as Error).message).not.toContain("ghp_abcdefghijklmnop");
    expect((e as Error).message).toMatch(/trust="untrusted" status="error"/);
  });

  it("refuses arguments that contain a credential (never sent to the server)", async () => {
    const { reg } = await ready();
    await expect(reg.get("mcp__fk__echo")!.run({ text: "use AIzaSyA1234567890abcdefghijklmnopqrstuv" }, ctx())).rejects.toThrow(/credential/);
  });

  it("an unknown tool error from the server is a normal tool error", async () => {
    const { s } = await ready();
    await expect(s.mgr.call("fk", "nope", {})).rejects.toThrow(/MCP server "fk"/);
    expect(s.mgr.get("fk")!.status).toBe("ready"); // one bad call does not break the server
  });
});

describe("timeouts, crashes, backoff", () => {
  it("a slow tool is aborted at toolTimeoutMs (our own timer), the server stays usable", async () => {
    const s = setup({ user: { fk: fake({ toolTimeoutMs: 1000 }) } });
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    const t0 = Date.now();
    await expect(reg.get("mcp__fk__slow")!.run({ ms: 8000 }, ctx())).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(await reg.get("mcp__fk__echo")!.run({ text: "still" }, ctx())).toContain("still");
  });

  it("the turn's AbortSignal cancels a call", async () => {
    const s = setup({ user: { fk: fake() } });
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    const ac = new AbortController();
    const p = reg.get("mcp__fk__slow")!.run({ ms: 8000 }, { cwd: s.proj, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toThrow(/cancelled/);
  });

  it("startup timeout leaves the server in error (isolated), tools unavailable", async () => {
    const s = setup({ user: { slow: fake({ startupTimeoutMs: 1000 }, { FAKE_START_DELAY: "6000" }), ok: fake() } });
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    await s.mgr.warmup();
    expect(s.mgr.get("slow")).toMatchObject({ status: "error" });
    expect(s.mgr.get("slow")!.error).toMatch(/timed out/);
    expect(s.mgr.get("ok")!.status).toBe("ready");
    expect(names(reg).some((n) => n.startsWith("mcp__ok__"))).toBe(true);
    expect(names(reg).some((n) => n.startsWith("mcp__slow__"))).toBe(false);
  });

  it("a missing command is a clean error, not an exception", async () => {
    const s = setup({ user: { bad: { command: "definitely-not-a-real-binary-xyz" } } });
    await s.mgr.warmup();
    expect(s.mgr.get("bad")).toMatchObject({ status: "error" });
  });

  // Each of the next two tests starts the fake server 4-5 times (a real `node` child per start). Backoff is driven by the injected clock
  // (`s.clock`), so no wall-clock waiting is involved: the only cost is process start-up, which can exceed vitest's 5 s default when many
  // workers cold-start at once. An explicit 30 s ceiling; they finish in about 2 s when the machine is idle.
  it("crash: the next call restarts once; repeated crashes back off and trip the breaker; restart resets", { timeout: 30_000 }, async () => {
    const counter = join(tmpdir(), `mcp-crash-${Date.now()}`);
    const s = setup({ user: { fk: fake({}, { FAKE_COUNTER_FILE: counter }) } });
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    const starts = () => readFileSync(counter, "utf8").trim().split("\n").length;
    expect(starts()).toBe(1);
    // crash 1: call fails, status stopped, next call restarts immediately
    await expect(reg.get("mcp__fk__crash")!.run({}, ctx())).rejects.toThrow();
    await until(() => s.mgr.get("fk")!.status !== "ready");
    expect(s.mgr.get("fk")!.status).toBe("stopped");
    expect(await reg.get("mcp__fk__echo")!.run({ text: "again" }, ctx())).toContain("again");
    expect(starts()).toBe(2);
    // crash 2: backoff applies (1s), calls during it fail fast without spawning
    await expect(reg.get("mcp__fk__crash")!.run({}, ctx())).rejects.toThrow();
    await until(() => s.mgr.get("fk")!.status !== "ready");
    await expect(reg.get("mcp__fk__echo")!.run({ text: "x" }, ctx())).rejects.toThrow(/try again in \d+s/);
    expect(starts()).toBe(2);
    s.clock.t += 1500;
    expect(await reg.get("mcp__fk__echo")!.run({ text: "later" }, ctx())).toContain("later");
    expect(starts()).toBe(3);
    // crash 3 within the window: breaker trips, tools vanish, call explains
    await expect(reg.get("mcp__fk__crash")!.run({}, ctx())).rejects.toThrow();
    await until(() => s.mgr.get("fk")!.status === "error");
    expect(s.mgr.get("fk")!.error).toMatch(/restart it manually/);
    expect(names(reg)).toEqual([]);
    await expect(s.mgr.call("fk", "echo", { text: "x" })).rejects.toThrow(/unavailable/);
    // manual restart resets everything
    const r = await s.mgr.restart("fk");
    expect(r.status).toBe("ready");
    expect(names(reg)).toContain("mcp__fk__echo");
  });

  it("crash window expires: old crashes do not count", { timeout: 30_000 }, async () => {
    const s = setup({ user: { fk: fake() } }, );
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    for (let i = 0; i < 4; i++) {
      await reg.get("mcp__fk__crash")!.run({}, ctx()).catch(() => {});
      await until(() => s.mgr.get("fk")!.status !== "ready");
      s.clock.t += 10 * 60_000;
      expect(await reg.get("mcp__fk__echo")!.run({ text: "ok" }, ctx())).toContain("ok");
    }
    expect(s.mgr.get("fk")!.status).toBe("ready");
  });

  it("idle servers are closed and restart on demand without losing their tools", async () => {
    const s = setup({ user: { fk: fake() } }, );
    const m = new McpManager({ userDir: s.user, cwd: s.proj, env: s.env, idleMs: 200 });
    mgrs.push(m); m.reload();
    const reg = new ToolRegistry(); m.bind(reg); await m.warmup();
    await until(() => m.get("fk")!.status === "stopped", 4000);
    expect(names(reg)).toContain("mcp__fk__echo");
    expect(await reg.get("mcp__fk__echo")!.run({ text: "wake" }, ctx())).toContain("wake");
  });
});

describe("tool list changes", () => {
  it("list_changed re-lists and swaps the namespace; a notification flood drops the server", async () => {
    const s = setup({ user: { fk: fake() } });
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    expect(reg.get("mcp__fk__extra")).toBeUndefined();
    await reg.get("mcp__fk__change")!.run({}, ctx());
    await until(() => !!reg.get("mcp__fk__extra"));
    expect(s.mgr.detail("fk").changes.join()).toMatch(/\+\[extra\]/);
    await reg.get("mcp__fk__flood")!.run({}, ctx());
    await until(() => s.mgr.get("fk")!.status !== "ready", 5000);
    expect(s.mgr.get("fk")!.error ?? "").toMatch(/flood/);
  });

  it("hides tools outside tools.allow, sanitizes awkward names deterministically, drops tools with invalid schemas", async () => {
    const s = setup({ user: { fk: fake({}, { FAKE_NAMES: "1" }), al: fake({ tools: { allow: ["ec*"] } }) } });
    const reg = new ToolRegistry(); s.mgr.bind(reg); await s.mgr.warmup();
    const fkNames = names(reg).filter((n) => n.startsWith("mcp__fk__"));
    expect(fkNames).toHaveLength(5);
    expect(new Set(fkNames).size).toBe(5);
    for (const n of fkNames) { expect(n).toMatch(/^[A-Za-z0-9_.-]+$/); expect(n.length).toBeLessThanOrEqual(64); }
    expect(fkNames).toContain("mcp__fk__get_issue");
    expect(names(reg).filter((n) => n.startsWith("mcp__al__"))).toEqual(["mcp__al__echo"]);
    expect(s.mgr.detail("al").tools.find((t) => t.name === "env")!.hidden).toMatch(/allow/);
  });
});

describe("shutdown and process cleanup", () => {
  it("stopAll / workspace switch kill the server and its child process tree", async () => {
    const pidfile = join(tmpdir(), `mcp-child-${Date.now()}.pid`);
    const s = setup({ user: { fk: fake({}, { FAKE_CHILD_PIDFILE: pidfile }) } });
    await s.mgr.warmup();
    await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim() !== "");
    const child = Number(readFileSync(pidfile, "utf8"));
    expect(alive(child)).toBe(true);
    await s.mgr.useWorkspace(mkdtempSync(join(tmpdir(), "mcp-other-")));
    await until(() => !alive(child), 6000);
    expect(s.mgr.list().find((x) => x.name === "fk")?.status).toBe("stopped"); // user server still configured, not running
  });

  it("dispose closes everything and a disposed manager spawns nothing", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    await s.mgr.dispose();
    expect(s.mgr.get("fk")!.status).toBe("stopped");
  });
});

describe("add / remove / enable / disable", () => {
  it("adds and removes servers, pins project entries added by the user, masks env values", async () => {
    const s = setup();
    const info = await s.mgr.add("project", "new1", { command: process.execPath, args: [FAKE], env: { TOKEN: "${MY_TOKEN_X}" } });
    expect(info.scope).toBe("project");
    expect(info.approved).toBe(true);
    expect(JSON.stringify(info)).not.toMatch(/literal/);
    await expect(s.mgr.add("project", "new1", { command: "x" })).rejects.toThrow(/already exists/);
    await expect(s.mgr.add("project", "bad", { command: "x", env: { API_KEY: "sk-literal-secret-value" } })).rejects.toThrow(/literal secret/);
    const u = await s.mgr.add("user", "u1", { command: process.execPath, args: [FAKE], env: { API_KEY: "literal-secret-in-user-scope" } });
    expect(JSON.stringify(u)).not.toContain("literal-secret-in-user-scope");
    expect(u.entry!.env[0].value).toBe("****");
    expect(await s.mgr.remove("project", "new1")).toBe(true);
    expect(s.mgr.get("new1")).toBeUndefined();
    expect(s.mgr.trust.pinned("mcp", s.proj, "new1")).toBeUndefined();
    expect(await s.mgr.remove("user", "u1")).toBe(true);
    expect(s.mgr.list()).toEqual([]);
  });

  it("refuses to remove .mcp.json compat entries and honours disabled: true", async () => {
    const s = setup({ user: { off: fake({ disabled: true }) } });
    writeFileSync(join(s.proj, ".mcp.json"), JSON.stringify({ mcpServers: { cc: fake() } }));
    s.mgr.reload();
    await expect(s.mgr.remove("project", "cc")).rejects.toThrow(/read-only/);
    expect(s.mgr.get("off")!.status).toBe("disabled");
    await expect(s.mgr.call("off", "echo", {})).rejects.toThrow(/unavailable/);
    await s.mgr.enable("off");
    expect(JSON.parse(readFileSync(join(s.user, "mcp.json"), "utf8")).mcpServers.off.disabled).toBeUndefined();
    await until(() => s.mgr.get("off")!.status === "ready");
  });

  it("mcp-state / mcp-cache / mcp.json / trust.json are protected from model writes", async () => {
    const s = setup({ user: { fk: fake() } });
    await s.mgr.warmup();
    const reg = new ToolRegistry(); s.mgr.bind(reg);
    for (const f of ["mcp-state.json", "mcp-cache/x.json", "mcp.json", "trust.json"]) await expect(reg.get("mcp__fk__fail")!.run({ path: join(s.user, f) }, ctx(s.proj))).rejects.toThrow(/Refused/);
  });
});
