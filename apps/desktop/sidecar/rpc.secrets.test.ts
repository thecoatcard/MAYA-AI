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
  it("app values override .env for the same names, clearing restores the .env value, others are untouched", () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: "ghp_" + "e".repeat(36), UNRELATED: "keep" };
    const names: string[][] = [];
    const a = new SecretsApplier(env, (n) => names.push(n));
    expect(a.sourceOf("GITHUB_TOKEN")).toBe("env");
    expect(a.apply({ env: { GITHUB_TOKEN: GH, NOTION_TOKEN: NT, AIMAGIC_TOKEN: K1 } })).toEqual({ applied: 3 });
    expect(env.GITHUB_TOKEN).toBe(GH);
    expect(a.sourceOf("GITHUB_TOKEN")).toBe("app");
    expect(a.sourceOf("NOTION_TOKEN")).toBe("app");
    expect(a.sourceOf("GMAIL_USER")).toBeUndefined();
    expect(a.apply({ env: { GITHUB_TOKEN: GH } })).toEqual({ applied: 0 }); // unchanged
    a.apply({ env: { GITHUB_TOKEN: null, NOTION_TOKEN: null, GMAIL_USER: null } });
    expect(env.GITHUB_TOKEN).toBe("ghp_" + "e".repeat(36)); // .env value is back
    expect(a.sourceOf("GITHUB_TOKEN")).toBe("env");
    expect(env.NOTION_TOKEN).toBeUndefined();
    expect(env.UNRELATED).toBe("keep");
    expect(names.length).toBe(2);
  });

  it("registers secret values for redaction (but not plain settings) and validates strictly", () => {
    const env: NodeJS.ProcessEnv = {};
    const a = new SecretsApplier(env);
    const GHX = "totallyCustomTokenValue123456789";
    a.apply({ env: { GITHUB_TOKEN: GHX, GMAIL_USER: "me@example.com", AIMAGIC_TOKEN: "customKeyNumberTwo000" } });
    expect(redactSecrets(`boom ${GHX} and customKeyNumberTwo000 for me@example.com`)).toBe("boom [REDACTED] and [REDACTED] for me@example.com");
    for (const bad of [{ env: { PATH: "x" } }, { env: { NODE_OPTIONS: "--require evil" } }, { env: { GITHUB_TOKEN: "a\nb" } }, { env: { GITHUB_TOKEN: 5 } }, { env: {}, extra: 1 }, null, { env: { GITHUB_TOKEN: "x".repeat(4001) } }]) {
      expect(() => a.apply(bad)).toThrow();
    }
    expect(env.PATH).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
  });
});

describe("connections.status with sources", () => {
  it("reports source (app|env) and masked values without revealing secrets", async () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: GH };
    const s = setup(env);
    s.rpc.secrets.apply({ env: { AIMAGIC_TOKEN: K1, AIMAGIC_EMAIL: "me@example.com", NOTION_TOKEN: NT, GMAIL_USER: "me@example.com", GMAIL_APP_PASSWORD: PW } });
    const st = await s.ok("connections.status");
    clean(st);
    const by = Object.fromEntries(st.map((x: any) => [x.id, x]));
    expect(by.aimagic).toMatchObject({ configured: true, source: "app", masked: "AI***A1", user: "me@example.com" });
    expect(by.github).toMatchObject({ configured: true, source: "env", masked: "gh***qq" });
    expect(by.notion).toMatchObject({ source: "app", masked: "nt***ww" });
    expect(by.gmail).toMatchObject({ configured: true, source: "app", user: "me@example.com", masked: "ab***op" });
    expect(s.events.some((e) => e.event === "connections.changed")).toBe(true);
    expect(maskSecret("short")).toBe("••••");
    // nothing configured -> no source/masked
    expect(connectionStatus({}).every((c) => c.source === undefined && c.masked === undefined)).toBe(true);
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

  it("github: GET /user only; a rejected token gives a friendly message without the token; notion: GET /users/me", async () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: GH, NOTION_TOKEN: NT };
    const calls: any[] = [];
    let status = 200;
    const fetchMock = vi.fn(async (url: any, init: any) => { calls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization }); return new Response(status === 200 ? "{}" : `bad credentials ${GH}`, { status }); });
    const probes = realProbes(() => "", { env, fetch: fetchMock as any });
    const s = setup(env, probes);
    expect(await s.ok("connections.test", { service: "github" })).toMatchObject({ ok: true, detail: "GitHub token accepted." });
    expect(calls[0]).toMatchObject({ url: "https://api.github.com/user", method: "GET", auth: `Bearer ${GH}` });
    expect(await s.ok("connections.test", { service: "notion" })).toMatchObject({ ok: true });
    expect(calls[1]).toMatchObject({ url: "https://api.notion.com/v1/users/me", method: "GET" });
    status = 401;
    const bad = await s.ok("connections.test", { service: "github" });
    expect(bad).toMatchObject({ ok: false, detail: "GitHub rejected the token (HTTP 401)." });
    clean(bad);
    fetchMock.mockImplementationOnce(async () => { throw new Error(`ECONNRESET for ${GH}`); });
    const net = await s.ok("connections.test", { service: "github" });
    expect(net).toMatchObject({ ok: false, detail: "Could not reach GitHub." });
    clean(net);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("mail ('mail' or 'gmail'): login only; failures are redacted; nothing is sent", async () => {
    const env: NodeJS.ProcessEnv = { GMAIL_USER: "me@example.com", GMAIL_APP_PASSWORD: PW };
    const checkMail = vi.fn(async () => {});
    const s = setup(env, realProbes(() => "", { env, checkMail }));
    expect(await s.ok("connections.test", { service: "mail" })).toMatchObject({ ok: true, detail: "Mail login succeeded." });
    expect(checkMail).toHaveBeenCalledTimes(1);
    checkMail.mockImplementationOnce(async () => { throw new Error(`Invalid credentials for ${PW} (abcdefghijklmnop)`); });
    const bad = await s.ok("connections.test", { service: "gmail" });
    expect(bad.ok).toBe(false);
    clean(bad);
    // unconfigured: never even probes
    const none = setup({}, realProbes(() => "", { env: {}, checkMail }));
    expect(await none.ok("connections.test", { service: "github" })).toMatchObject({ ok: false });
    expect(checkMail).toHaveBeenCalledTimes(2);
  });

  it("times out instead of hanging", async () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: GH };
    const probes = realProbes(() => "", { env, fetch: ((_u: any, init: any) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))) as any });
    const r = await testConnection("github", probes, env, 30);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/timed out/);
  });
});

describe("live agent refresh", () => {
  it("drops live context, late callbacks and queued sends on sign-out without deleting saved history", async () => {
    const events: any[] = [];
    const abort = vi.fn();
    let finish!: () => void;
    const late = new Promise<void>((resolve) => { finish = resolve; });
    const rpc = new Rpc({
      workspace: new Workspace({ cwd: tmp(), explicit: true }), env: {},
      makeAgent: (h) => ({
        history: [], abort,
        async send(text) {
          this.history!.push({ role: "user", parts: [{ type: "text", text }] });
          if (text === "paused") {
            await late;
            h.onDelta({ type: "text", text: "stale" });
            h.onText("stale");
            return "stale";
          }
          return text;
        },
      }),
      startVoice: async () => ({ sendAudio() {}, sendText() {}, close() {} }),
    }, (event, data) => events.push({ event, data }));
    const send = (text: string) => rpc.handle({ method: "chat.send", params: { text } });
    rpc.secrets.apply({ env: { AIMAGIC_TOKEN: K1 } });
    await send("first");
    await vi.waitFor(() => expect(events.some(e => e.event === "chat.done")).toBe(true));
    const original = rpc.sessionId;
    await send("paused");
    await send("queued");
    rpc.secrets.apply({ env: { AIMAGIC_TOKEN: null } });
    expect(rpc.sessionId).toBeUndefined();
    expect(abort).toHaveBeenCalled();
    rpc.secrets.apply({ env: { AIMAGIC_TOKEN: K2 } });
    events.length = 0;
    await send("second");
    finish();
    await vi.waitFor(() => expect(events.some(e => e.event === "chat.done")).toBe(true));
    expect(rpc.sessionId).not.toBe(original);
    expect(events.filter(e => e.event === "text" || e.event === "text.delta").map(e => e.data.text)).toEqual(["second"]);
    const list = (await rpc.handle({ method: "sessions.list" })).result as any[];
    expect(list.find(s => s.id === original)?.messageCount).toBe(1);
    expect(list.find(s => s.id === rpc.sessionId)?.messageCount).toBe(1);
    await rpc.shutdown();
  });
  it("stops preparation before agent dispatch on chat.abort", async () => {
    const s = setup({});
    let unblock!: () => void;
    const delayed = new Promise<void>((resolve) => { unblock = resolve; });
    const prepare = s.rpc.mentions.prepare.bind(s.rpc.mentions);
    const spy = vi.spyOn(s.rpc.mentions, "prepare").mockImplementation(async (...args) => { await delayed; return prepare(...args); });
    const outgoing = s.call("chat.send", { text: "delayed" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect((await s.call("sessions.new")).error).toMatch(/finish sending/);
    await s.ok("chat.abort");
    unblock();
    expect((await outgoing).error).toMatch(/cancelled/);
    expect(s.events.some(e => e.event === "chat.user")).toBe(false);
    await s.rpc.shutdown();
  });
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
    rpc.secrets.apply({ env: { GITHUB_TOKEN: GH } });
    await ok("chat.send", { text: "two" });
    await vi.waitFor(() => expect(events.filter((e) => e.event === "chat.done").length).toBe(2));
    expect(built.length).toBe(2);
    expect(built[1].history.map((m: any) => m.parts[0].text)).toEqual(["one", "two"]);
  });
});
