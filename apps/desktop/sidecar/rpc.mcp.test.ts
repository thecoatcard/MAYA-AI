import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore, ModeController } from "@coatcard/core";
import { McpManager } from "@coatcard/mcp";
import { Rpc, type Deps } from "./rpc.js";
import { Workspace } from "./workspace.js";

const FAKE = resolve(__dirname, "../../../packages/mcp/test/fakeServer.mjs");
const dirs: string[] = [];
const rpcs: Rpc[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-rpcmcp-")); dirs.push(d); return d; };
afterEach(async () => {
  for (const r of rpcs.splice(0)) await r.mcp.dispose();
  for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

function setup() {
  const cwd = tmp(), userDir = tmp();
  const mcp = new McpManager({ userDir, cwd, env: { ...process.env } });
  const events: { event: string; data: any }[] = [];
  const deps: Deps = {
    modes: new ModeController("manual"), workspace: new Workspace({ cwd }), userMemory: new MemoryStore(tmp()), mcp,
    makeAgent: () => { throw new Error("not used"); }, startVoice: async () => { throw new Error("not used"); },
  };
  const rpc = new Rpc(deps, (event, data) => events.push({ event, data }));
  rpcs.push(rpc);
  const call = async (method: string, params: unknown = {}) => {
    const r = await rpc.handle({ id: 1, method, params });
    if (r.error) throw new Error(r.error);
    return r.result as any;
  };
  return { cwd, userDir, call, events, mcp };
}
const entry = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FAKE], ...extra });

describe("mcp.* RPC", () => {
  it("add / list / get / restart / setReadOnly / remove with masked env and mcp.status events", async () => {
    const s = setup();
    expect((await s.call("mcp.list")).servers).toEqual([]);
    const added = await s.call("mcp.add", { scope: "user", name: "fk", entry: entry({ env: { API_KEY: "literal-value-should-never-echo" } }) });
    expect(added.ok).toBe(true);
    expect(JSON.stringify(added)).not.toContain("literal-value-should-never-echo");
    expect(added.server.entry.env).toEqual([{ name: "API_KEY", value: "****" }]);
    const r = await s.call("mcp.restart", { server: "fk" });
    expect(r.server.status).toBe("ready");
    const statuses = s.events.filter((e) => e.event === "mcp.status").map((e) => e.data);
    expect(statuses.some((d) => d.server === "fk" && d.status === "connecting")).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ server: "fk", scope: "user", status: "ready" });
    expect(statuses.at(-1).toolCount).toBeGreaterThan(5);
    const g = await s.call("mcp.get", { server: "fk" });
    expect(g.server.tools.find((t: any) => t.name === "echo")).toMatchObject({ exposedName: "mcp__fk__echo", risk: "external", readOnly: false });
    expect(g.server.commandLine).toContain("fakeServer.mjs");
    expect(g.server.log).not.toMatch(/ghp_/);
    const ro = await s.call("mcp.setReadOnly", { server: "fk", tool: "echo", readOnly: true });
    expect(ro.tool).toMatchObject({ name: "echo", risk: "read", readOnly: true });
    expect((await s.call("mcp.list")).servers[0]).toMatchObject({ name: "fk", status: "ready", scope: "user" });
    expect(await s.call("mcp.remove", { scope: "user", name: "fk" })).toEqual({ ok: true, removed: true });
    expect((await s.call("mcp.list")).servers).toEqual([]);
  });

  it("project servers need approval by hash; enable/disable round trip", async () => {
    const s = setup();
    mkdirSync(join(s.cwd, ".coatcard"), { recursive: true });
    writeFileSync(join(s.cwd, ".coatcard", "mcp.json"), JSON.stringify({ mcpServers: { px: entry() } }));
    const l = await s.call("mcp.list", { refresh: true });
    expect(l.servers[0]).toMatchObject({ name: "px", scope: "project", status: "needs-approval", approved: false });
    const sha = l.servers[0].sha256;
    await expect(s.call("mcp.enable", { server: "px" })).rejects.toThrow(/review/);
    const e = await s.call("mcp.enable", { server: "px", sha256: sha });
    expect(e.server.approved).toBe(true);
    const d = await s.call("mcp.disable", { server: "px" });
    expect(d.server.status).toBe("disabled");
  });

  it("validates parameters and surfaces failures as errors", async () => {
    const s = setup();
    await expect(s.call("mcp.get", { server: "Bad Name" })).rejects.toThrow();
    await expect(s.call("mcp.get", { server: "nope" })).rejects.toThrow(/unknown MCP server/);
    await expect(s.call("mcp.add", { scope: "user", name: "x", entry: { command: "node", bogus: true } })).rejects.toThrow();
    await expect(s.call("mcp.add", { scope: "project", name: "x", entry: { command: "node", env: { API_TOKEN: "sk-abcdefghijklmnop" } } })).rejects.toThrow(/literal secret/);
    await expect(s.call("mcp.setReadOnly", { server: "x", tool: "t", readOnly: true, extra: 1 })).rejects.toThrow();
  });
});
