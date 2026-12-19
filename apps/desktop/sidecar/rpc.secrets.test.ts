import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactSecrets } from "@coatcard/core";
import { Rpc, type Deps } from "./rpc.js";
import { SecretsApplier, maskSecret } from "./secrets.js";
import { realProbes } from "./probes.js";
import { connectionStatus, testConnection } from "./connections.js";
import { Workspace } from "./workspace.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "coatcard-sec-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows */ } });

const K1 = "AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const K2 = "AIzaSyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const GH = "ghp_" + "q".repeat(36);
const NT = "ntn_" + "w".repeat(40);
const PW = "abcd efgh ijkl mnop";
const ALL = [K1, K2, GH, NT, PW, "abcdefghijklmnop"];
const clean = (v: unknown) => { const j = JSON.stringify(v); for (const s of ALL) expect(j).not.toContain(s); };

function setup(env: NodeJS.ProcessEnv, probes?: Deps["probes"]) {
  const events: any[] = [];
  const rpc = new Rpc({
    workspace: new Workspace({ cwd: tmp(), explicit: true }), env, probes,
    makeAgent: () => ({ send: async () => "x" }), startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
  }, (event, data) => events.push({ event, data }));
  const call = (method: string, params: any = {}) => rpc.handle({ id: 1, method, params });
  const ok = async (method: string, params: any = {}) => { const r = await call(method, params); if (r.error) throw new Error(r.error); return r.result as any; };
  return { rpc, events, call, ok };
}

describe("SecretsApplier (secrets.apply)", () => {
  it("overrides only active values and restores the AiMagic dotenv baseline", () => {
    const env: NodeJS.ProcessEnv = { AIMAGIC_TOKEN: K2, UNRELATED: "keep" };
    const changed: string[][] = [];
    const applier = new SecretsApplier(env, names => changed.push(names));
    expect(applier.sourceOf("AIMAGIC_TOKEN")).toBe("env");
    expect(applier.apply({ env: { AIMAGIC_TOKEN: K1 } })).toEqual({ applied: 1 });
    expect(env.AIMAGIC_TOKEN).toBe(K1);
    expect(applier.sourceOf("AIMAGIC_TOKEN")).toBe("app");
    expect(applier.apply({ env: { AIMAGIC_TOKEN: K1 } })).toEqual({ applied: 0 });
    applier.apply({ env: { AIMAGIC_TOKEN: null } });
    expect(env.AIMAGIC_TOKEN).toBe(K2);
    expect(applier.sourceOf("AIMAGIC_TOKEN")).toBe("env");
    expect(env.UNRELATED).toBe("keep");
    expect(changed).toEqual([["AIMAGIC_TOKEN"], ["AIMAGIC_TOKEN"]]);
  });

  it("rejects legacy connector settings atomically and still registers active secrets for redaction", () => {
    const env: NodeJS.ProcessEnv = {};
    const applier = new SecretsApplier(env);
    for (const [name, value] of Object.entries({ GITHUB_TOKEN: GH, NOTION_TOKEN: NT, GMAIL_USER: "archive@example.test", GMAIL_APP_PASSWORD: PW, COATCARD_MAIL_PROVIDER: "gmail" })) {
      expect(() => applier.apply({ env: { AIMAGIC_TOKEN: K1, [name]: value } })).toThrow("unknown secret name");
      expect(env).toEqual({});
    }
    applier.apply({ env: { AIMAGIC_EMAIL: "me@example.com", AIMAGIC_TOKEN: "customKeyNumberTwo000" } });
    expect(redactSecrets("boom customKeyNumberTwo000 for me@example.com")).toBe("boom [REDACTED] for me@example.com");
    for (const bad of [{ env: { PATH: "x" } }, { env: { AIMAGIC_TOKEN: "a\nb" } }, { env: { AIMAGIC_TOKEN: 5 } }, { env: {}, extra: 1 }, null, { env: { AIMAGIC_TOKEN: "x".repeat(4001) } }]) {
      expect(() => applier.apply(bad)).toThrow();
    }
  });
});

describe("connections.status with sources", () => {
  it("reports AiMagic source and masked value without exposing retired settings", async () => {
    const env: NodeJS.ProcessEnv = { AIMAGIC_TOKEN: K2, GITHUB_TOKEN: GH, NOTION_TOKEN: NT, GMAIL_APP_PASSWORD: PW };
    const s = setup(env);
    expect(await s.ok("connections.status")).toMatchObject([{ id: "aimagic", source: "env", masked: "AI***B2" }]);
    s.rpc.secrets.apply({ env: { AIMAGIC_TOKEN: K1, AIMAGIC_EMAIL: "me@example.com" } });
    const status = await s.ok("connections.status");
    clean(status);
    expect(status).toMatchObject([{ id: "aimagic", configured: true, source: "app", masked: "AI***A1", user: "me@example.com" }]);
    expect(s.events.some((e) => e.event === "connections.changed")).toBe(true);
    expect(maskSecret("short")).not.toContain("short");
    expect(connectionStatus({}).every(c => c.source === undefined && c.masked === undefined)).toBe(true);
  });

  it("the renderer-facing secrets.* RPCs never store anything: {available:false, reason}", async () => {
    const env: NodeJS.ProcessEnv = {};
    const s = setup(env);
    for (const m of ["secrets.status", "secrets.set", "secrets.clear"]) {
      const r = await s.ok(m, m === "secrets.status" ? {} : { service: "github", fields: { token: GH } });
      expect(r).toMatchObject({ available: false, reason: expect.any(String) });
      clean(r);
    }
    expect(env.GITHUB_TOKEN).toBeUndefined();
    // and secrets.apply is not an RPC method at all (only the main process line handler knows it)
    expect((await s.call("secrets.apply", { env: { GITHUB_TOKEN: GH } })).error).toMatch(/unknown method/);
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });
});

describe("connections.test (read-only, mocked network)", () => {
  it("AiMagic service and legacy id forms probe the signed-in account", async () => {
    const env: NodeJS.ProcessEnv = { AIMAGIC_TOKEN: K1 };
    const checkAiMagic = vi.fn(async () => ({ plan: "free", remaining: 48, limit: 50 }));
    const probes = realProbes(() => "", { env, checkAiMagic });
    const s = setup(env, probes);
    const message = "AiMagic connected (free plan, 48/50 remaining today).";
    expect(await s.ok("connections.test", { service: "aimagic" })).toEqual({ ok: true, message, detail: message });
    expect(checkAiMagic).toHaveBeenCalledWith(K1, undefined, expect.anything());
    expect(await s.ok("connections.test", { id: "aimagic" })).toEqual({ ok: true, message });
    expect((await s.call("connections.test", {})).error).toMatch(/invalid params/);
    expect((await s.call("connections.test", { service: "slack" })).error).toMatch(/invalid params/);
    expect((await s.call("connections.test", { service: "aimagic", extra: 1 })).error).toMatch(/invalid params/);
  });

  it("never exposes direct provider probes, even when legacy credentials are inherited", async () => {
    const env: NodeJS.ProcessEnv = { AIMAGIC_TOKEN: K1, GITHUB_TOKEN: GH, NOTION_TOKEN: NT, GMAIL_APP_PASSWORD: PW };
    const checkAiMagic = vi.fn();
    const probes = realProbes(() => "", { env, checkAiMagic });
    expect(Object.keys(probes)).toEqual(["aimagic"]);
    const s = setup(env, probes);
    for (const service of ["mail", "gmail", "github", "notion"]) {
      expect((await s.call("connections.test", { service })).error).toMatch(/invalid params/);
    }
    expect(checkAiMagic).not.toHaveBeenCalled();
  });

  it("times out instead of hanging", async () => {
    const env = { AIMAGIC_TOKEN: K1 };
    const probes = realProbes(() => "", { env, checkAiMagic: () => new Promise(() => {}) });
    await expect(testConnection("aimagic", probes, env, 30)).resolves.toMatchObject({ ok: false, code: "TIMEOUT" });
  });
});

describe("live agent refresh", () => {
  it("applying secrets rebuilds the chat agent before the next turn, keeping the conversation", async () => {
    const built: any[] = [];
    const env: NodeJS.ProcessEnv = {};
    const events: any[] = [];
    const rpc = new Rpc({
      workspace: new Workspace({ cwd: tmp(), explicit: true }), env,
      makeAgent: () => { const a: any = { history: [], send: async (t: string) => { a.history.push({ role: "user", parts: [{ type: "text", text: t }] }); return "ok"; } }; built.push(a); return a; },
      startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
    }, (event, data) => events.push({ event, data }));
    const ok = (m: string, p: any = {}) => rpc.handle({ id: 1, method: m, params: p });
    await ok("chat.send", { text: "one" });
    await vi.waitFor(() => expect(events.some((e) => e.event === "chat.done")).toBe(true));
    rpc.secrets.apply({ env: { AIMAGIC_TOKEN: K1 } });
    await ok("chat.send", { text: "two" });
    await vi.waitFor(() => expect(events.filter((e) => e.event === "chat.done").length).toBe(2));
    expect(built.length).toBe(2);
    expect(built[1].history.map((m: any) => m.parts[0].text)).toEqual(["one", "two"]);
  });
});
