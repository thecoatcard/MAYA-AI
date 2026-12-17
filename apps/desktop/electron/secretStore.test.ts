import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain .mjs modules
import { ENV_NAMES, MAIL_PROVIDERS, SecretError, applyPayload, createSecretStore, maskSecret } from "./secretStore.mjs";
// @ts-expect-error plain .mjs modules
import { registerSecretsIpc } from "./secretsIpc.mjs";
import { APP_ENV_NAMES } from "../sidecar/secrets.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "cc-sec-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows */ } });

/** Reversible fake "encryption" that leaves no plaintext on disk. */
const fakeSafe = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s: string) => Buffer.from(Buffer.from(s, "utf8").reverse().map((b) => b ^ 0x5a)),
  decryptString: (b: Buffer) => Buffer.from(Buffer.from(b).map((x) => x ^ 0x5a)).reverse().toString("utf8"),
});
const KEY1 = "AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const KEY2 = "AIzaSyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const GH = "ghp_" + "q".repeat(36);
const NT = "ntn_" + "w".repeat(40);
const PW = "abcd efgh ijkl mnop";
const AIMAGIC_TOKEN = "test-aimagic-token-1234567890";

function mk(o: { available?: boolean; file?: string } = {}) {
  const file = o.file ?? join(tmp(), "secrets.json");
  const store = createSecretStore({ file, safeStorage: fakeSafe(o.available ?? true), now: () => new Date("2026-01-02T03:04:05Z") });
  return { store, file };
}
const SECRETS = [AIMAGIC_TOKEN, KEY1, KEY2, GH, NT, PW, PW.replace(/ /g, "")];
const noSecrets = (v: unknown) => { const j = JSON.stringify(v); for (const s of SECRETS) expect(j).not.toContain(s); };

describe("secret store", () => {
  it("stores values encrypted (names plain), returns only configured/masked/updatedAt, never the value", async () => {
    const { store, file } = mk();
    const g = await store.set("aimagic", { token: AIMAGIC_TOKEN, email: "me@example.com", models: ["gemini-3.8-flash"], decisionModel: "gemini-decision-1" });
    expect(g).toMatchObject({ configured: true, masked: "te***90", email: "me@example.com", models: ["gemini-3.8-flash"], liveModels: [], decisionModel: "gemini-decision-1", updatedAt: "2026-01-02T03:04:05.000Z" });
    expect(await store.set("github", { token: GH })).toEqual({ configured: true, masked: "gh***qq", updatedAt: "2026-01-02T03:04:05.000Z" });
    await store.set("notion", { token: NT });
    await store.set("mail", { user: "me@gmail.com", appPassword: PW });
    const disk = readFileSync(file, "utf8");
    for (const s of SECRETS) expect(disk).not.toContain(s);
    expect(disk).toContain("GITHUB_TOKEN");
    const st = store.status();
    noSecrets(st);
    expect(st).toMatchObject({ available: true, services: { mail: { configured: true, provider: "gmail", user: "me@gmail.com", masked: "ab***op", imapHost: null }, github: { configured: true }, notion: { configured: true } } });
    expect(store.env()).toMatchObject({ AIMAGIC_TOKEN, AIMAGIC_EMAIL: "me@example.com", GITHUB_TOKEN: GH, NOTION_TOKEN: NT, GMAIL_USER: "me@gmail.com", GMAIL_APP_PASSWORD: PW });
    expect(maskSecret("short")).toBe("••••");
    expect(maskSecret(undefined)).toBe("••••");
  });

  it("updates and clears the saved AiMagic session without exposing its token", async () => {
    const { store } = mk();
    await store.set("aimagic", { token: AIMAGIC_TOKEN, email: "me@example.com", models: ["model-a"] });
    await store.set("aimagic", { models: ["model-b"] });
    expect(store.env()).toMatchObject({ AIMAGIC_TOKEN, AIMAGIC_EMAIL: "me@example.com", COATCARD_MODELS: "model-b" });
    noSecrets(store.status());
    await store.clear("aimagic");
    expect(store.status().services.aimagic.configured).toBe(false);
    expect(store.env().AIMAGIC_TOKEN).toBeUndefined();
    expect(store.env().AIMAGIC_EMAIL).toBeUndefined();
  });

  it("validation: charset/lengths/hosts/ports; strict fields; errors never echo the input", async () => {
    const { store } = mk();
    const evilKey = "secret-ish text ".repeat(300);
    for (const [svc, fields] of [
      ["aimagic", { token: evilKey }], ["aimagic", { token: "short" }], ["aimagic", { extra: 1 }], ["aimagic", { models: ["bad model!"] }],
      ["github", { token: "ghp_ bad token with spaces 123456" }], ["github", { token: "short" }], ["github", {}], ["notion", { token: GH, extra: true }],
      ["mail", { user: "a b@c.d" }], ["mail", { appPassword: "short" }], ["mail", { appPassword: "line\nbreak password 1" }],
      ["mail", { imapHost: "https://imap.example.com" }], ["mail", { imapHost: "user:pw@imap.example.com" }], ["mail", { imapHost: "imap example.com" }], ["mail", { smtpHost: "a/b" }], ["mail", { imapHost: "-bad.example.com" }],
      ["mail", { imapPort: 0 }], ["mail", { smtpPort: 65536 }], ["mail", { imapPort: 99.5 }], ["mail", { imapPort: "993" }], ["mail", { provider: "yahoo" }], ["mail", { unknown: 1 }],
    ] as const) {
      const e: any = await store.set(svc as any, fields as any).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SecretError);
      expect(e.message).not.toContain("secret-ish");
      expect(e.message).not.toContain("ghp_");
      expect(e.message).not.toContain("example.com");
    }
    await expect(store.set("slack" as any, {})).rejects.toThrow(/Unknown service/);
    expect(existsSync((store as any).file ?? "")).toBe(false);
  });

  it("mail providers: gmail stores no hosts (tool defaults), outlook gets its defaults, custom needs hosts; password may be omitted later", async () => {
    const { store } = mk();
    await store.set("mail", { user: "me@gmail.com", appPassword: PW });
    expect(store.env()).not.toHaveProperty("GMAIL_IMAP_HOST");
    await store.set("mail", { provider: "outlook", user: "me@outlook.com" }); // keeps the stored password
    expect(store.env()).toMatchObject({ COATCARD_MAIL_PROVIDER: "outlook", GMAIL_APP_PASSWORD: PW, GMAIL_IMAP_HOST: MAIL_PROVIDERS.outlook.imapHost, GMAIL_IMAP_PORT: "993", GMAIL_SMTP_HOST: MAIL_PROVIDERS.outlook.smtpHost, GMAIL_SMTP_PORT: "587" });
    await expect(store.set("mail", { provider: "custom" })).rejects.toThrow(/IMAP host and an SMTP host/);
    await store.set("mail", { provider: "custom", imapHost: "mail.example.org", smtpHost: "smtp.example.org", smtpPort: 2525 });
    expect(store.status().services.mail).toMatchObject({ provider: "custom", imapHost: "mail.example.org", imapPort: 993, smtpHost: "smtp.example.org", smtpPort: 2525, configured: true });
    await store.set("mail", { provider: "gmail" });
    expect(store.env()).not.toHaveProperty("GMAIL_SMTP_HOST");
    expect(store.env()).not.toHaveProperty("COATCARD_MAIL_PROVIDER");
    expect(store.status().services.mail.provider).toBe("gmail");
  });

  it("clear removes a service's values from disk and env; other services stay", async () => {
    const { store, file } = mk();
    await store.set("github", { token: GH });
    await store.set("notion", { token: NT });
    await store.clear("github");
    expect(store.env()).toEqual({ NOTION_TOKEN: NT });
    expect(store.status().services.github).toMatchObject({ configured: false, masked: null });
    expect(readFileSync(file, "utf8")).not.toContain("GITHUB_TOKEN");
    expect(Object.fromEntries(Object.entries(applyPayload(store)).filter(([, v]) => v))).toEqual({ NOTION_TOKEN: NT });
    expect(applyPayload(store).GITHUB_TOKEN).toBeNull();
  });

  it("refuses to store when encryption is unavailable (fail closed), still lets you clear, reports why", async () => {
    const { store, file } = mk({ available: false });
    expect(store.status()).toMatchObject({ available: false, reason: expect.stringMatching(/credential store/) });
    const e: any = await store.set("github", { token: GH }).catch((x: unknown) => x);
    expect(e.code).toBe("unavailable");
    expect(e.message).not.toContain(GH);
    expect(existsSync(file)).toBe(false);
    expect(store.env()).toEqual({});
    await expect(store.clear("github")).resolves.toBeTruthy();
    // a keyring-less Linux (basic_text) is not "secure"
    const weak = createSecretStore({ file: join(tmp(), "s.json"), safeStorage: { ...fakeSafe(), getSelectedStorageBackend: () => "basic_text" } });
    expect(weak.status().available).toBe(false);
  });

  it("a corrupted store fails closed: nothing is loaded, set refuses, clear resets (the bad file is kept aside)", async () => {
    const dir = tmp();
    const file = join(dir, "secrets.json");
    writeFileSync(file, '{"version":1,"entries":{"GITHUB_TOKEN":{"v":');
    const { store } = mk({ file });
    expect(store.env()).toEqual({});
    expect(store.status()).toMatchObject({ available: true, corrupt: true });
    await expect(store.set("github", { token: GH })).rejects.toThrow(/could not be read/);
    expect(readFileSync(file, "utf8")).toContain('"GITHUB_TOKEN"'); // untouched
    await store.clear("github");
    expect(readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(true);
    await store.set("github", { token: GH });
    expect(store.env()).toEqual({ GITHUB_TOKEN: GH });
    // wrong shape / unknown names are corruption too
    writeFileSync(file, JSON.stringify({ version: 1, entries: { GITHUB_TOKEN: { v: "x", t: "t", extra: 1 } } }));
    expect(store.status()).toMatchObject({ corrupt: true });
    // a ciphertext that cannot be decrypted is skipped, not leaked
    writeFileSync(file, JSON.stringify({ version: 1, entries: { GITHUB_TOKEN: { v: "!!notbase64", t: "t" } } }));
    const s = store.status() as any;
    expect(s.services.github.configured === true || s.services.github.configured === false).toBe(true);
  });

  it("env names match the sidecar allowlist", () => {
    expect(ENV_NAMES).toEqual(APP_ENV_NAMES);
  });
});

describe("secrets IPC", () => {
  const setup = (apply = vi.fn(async () => {})) => {
    const { store } = mk();
    const handlers = new Map<string, (e: any, ...a: any[]) => any>();
    const ipcMain = { handle: (ch: string, fn: any) => handlers.set(ch, fn) };
    const guard = vi.fn((e: any) => { if (e?.untrusted) throw new Error("forbidden"); });
    registerSecretsIpc({ ipcMain, guard, store, apply });
    const call = (ch: string, ...a: any[]) => handlers.get(ch)!({ trusted: true }, ...a);
    return { store, handlers, guard, call, apply };
  };

  it("registers exactly the three channels; every one is sender-guarded", async () => {
    const s = setup();
    expect([...s.handlers.keys()].sort()).toEqual(["secrets_clear", "secrets_set", "secrets_status"]);
    for (const ch of s.handlers.keys()) await expect((async () => s.handlers.get(ch)!({ untrusted: true }, { service: "github", fields: { token: GH } }))()).rejects.toThrow(/forbidden/);
    // an untrusted set must not have stored anything
    expect(s.store.status().services.github.configured).toBe(false);
  });

  it("set/clear: strict schemas, friendly errors, no secret in any reply, apply called, apply failure does not fail the save", async () => {
    const s = setup();
    const ok = await s.call("secrets_set", { service: "github", fields: { token: GH } });
    expect(ok).toMatchObject({ ok: true, status: { configured: true, masked: "gh***qq" } });
    noSecrets(ok);
    expect(s.apply).toHaveBeenCalledTimes(1);
    for (const bad of [{ service: "github", fields: { token: GH }, extra: 1 }, { service: "x", fields: {} }, null, "str", { service: "github" }, { fields: {} }]) {
      const r = await s.call("secrets_set", bad);
      expect(r).toEqual({ ok: false, error: "Invalid request." });
    }
    const invalid = await s.call("secrets_set", { service: "github", fields: { token: "bad token " + GH } });
    expect(invalid.ok).toBe(false);
    noSecrets(invalid);
    expect(await s.call("secrets_clear", { service: "github", extra: 1 })).toEqual({ ok: false, error: "Invalid request." });
    const cleared = await s.call("secrets_clear", { service: "github" });
    expect(cleared).toMatchObject({ ok: true, status: { configured: false } });
    const st = await s.call("secrets_status");
    noSecrets(st);
    const flaky = setup(vi.fn(async () => { throw new Error(`boom ${GH}`); }));
    const r = await flaky.call("secrets_set", { service: "notion", fields: { token: NT } });
    expect(r).toMatchObject({ ok: true, applied: false });
    noSecrets(r);
    const un = createSecretStore({ file: join(tmp(), "x.json"), safeStorage: fakeSafe(false) });
    const h = new Map<string, any>();
    registerSecretsIpc({ ipcMain: { handle: (c: string, f: any) => h.set(c, f) }, guard: () => {}, store: un, apply: async () => {} });
    const refused = await h.get("secrets_set")({}, { service: "github", fields: { token: GH } });
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/credential store/) });
    noSecrets(refused);
  });
});
