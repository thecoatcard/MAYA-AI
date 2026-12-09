import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpManager } from "@coatcard/mcp";
import { mcpCommand } from "./mcpCmd.js";

const FAKE = resolve(__dirname, "../../../packages/mcp/test/fakeServer.mjs");
const dirs: string[] = [];
const mgrs: McpManager[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-climcp-")); dirs.push(d); return d; };
afterEach(async () => {
  for (const m of mgrs.splice(0)) await m.dispose();
  for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

function setup() {
  const cwd = tmp(), userDir = tmp();
  mkdirSync(join(cwd, ".coatcard"));
  writeFileSync(join(cwd, ".coatcard", "mcp.json"), JSON.stringify({ mcpServers: { px: { command: process.execPath, args: [FAKE], env: { MY_TOKEN: "${MY_TOKEN}" } } } }));
  writeFileSync(join(userDir, "mcp.json"), JSON.stringify({ mcpServers: { ux: { command: process.execPath, args: [FAKE] } } }));
  const mgr = new McpManager({ userDir, cwd, env: { ...process.env, MY_TOKEN: "tok-value-12345678" } });
  mgrs.push(mgr);
  const io = (answer: boolean, asked: string[] = []) => ({ mgr, cwd, confirm: async (q: string) => { asked.push(q); return answer; } });
  return { mgr, io };
}

describe("/mcp command", () => {
  it("lists, reviews a project server before trusting it, and never prints env values", async () => {
    const s = setup();
    const list = (await mcpCommand("", s.io(false))).join("\n");
    expect(list).toMatch(/\[REVIEW\] px {2}\(project, stdio\)/);
    expect(list).toMatch(/\[idle {2}\] ux {2}\(user, stdio\)/);
    expect(list).toMatch(/\/mcp trust/);
    const asked: string[] = [];
    expect(await mcpCommand("trust px", s.io(false, asked))).toEqual(["  not approved"]);
    expect(asked[0]).toContain("fakeServer.mjs");
    expect(asked[0]).toContain("references ${MY_TOKEN}");
    expect(asked[0]).toContain("will receive your MY_TOKEN");
    expect(asked[0]).not.toContain("tok-value-12345678");
    expect(s.mgr.trust.pinned("mcp", s.mgr.workspace, "px")).toBeUndefined();
    const ok = await mcpCommand("trust px", s.io(true));
    expect(ok[0]).toMatch(/enabled px: ready \(\d+ tools\)/);
    expect(s.mgr.get("px")?.approved).toBe(true);
  });

  it("tools / show / readonly (with confirmation) / restart / disable", async () => {
    const s = setup();
    const tools = (await mcpCommand("tools ux", s.io(false))).join("\n");
    expect(tools).toMatch(/\[asks {2}\] echo/);
    const asked: string[] = [];
    expect(await mcpCommand("readonly ux echo", s.io(false, asked))).toEqual(["  unchanged"]);
    expect(asked[0]).toMatch(/WITHOUT asking/);
    expect(await mcpCommand("readonly ux echo", s.io(true))).toEqual(["  ux/echo: read-only"]);
    expect((await mcpCommand("tools ux", s.io(false))).join("\n")).toMatch(/\[read {2}\] echo/);
    expect(await mcpCommand("readonly ux echo off", s.io(false))).toEqual(["  ux/echo: asks before running again"]);
    expect((await mcpCommand("show ux", s.io(false))).join("\n")).toMatch(/ux \(user, stdio, ready\)/);
    expect((await mcpCommand("restart ux", s.io(false)))[0]).toMatch(/ux: ready/);
    expect(await mcpCommand("disable ux", s.io(false))).toEqual(["  disabled ux"]);
    expect((await mcpCommand("show nope", s.io(false)))[0]).toMatch(/unknown MCP server/);
    expect((await mcpCommand("bogus ux", s.io(false)))[0]).toMatch(/usage/);
  });
});
