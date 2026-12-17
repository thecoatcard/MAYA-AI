import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain .mjs modules
import { ENV_NAMES, SecretError, applyPayload, createSecretStore, maskSecret } from "./secretStore.mjs";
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
    const disk = readFileSync(file, "utf8");
    for (const s of SECRETS) expect(disk).not.toContain(s);
    const st = store.status();
    noSecrets(st);
    expect(Object.keys(st.services)).toEqual(["aimagic"]);
    expect(store.env()).toMatchObject({ AIMAGIC_TOKEN, AIMAGIC_EMAIL: "me@example.com" });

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

  it("keeps legacy ciphertext opaque and unchanged after AiMagic writes or clear", async () => {
    const file = join(tmp(), "legacy-secrets.json");
    // Legacy field names plus synthetic ciphertext; none of these should reach decryption.
    const archived = Object.fromEntries([
      "COATCARD_MAIL_PROVIDER", "GMAIL_USER", "GMAIL_APP_PASSWORD", "GMAIL_IMAP_HOST",
      "GMAIL_IMAP_PORT", "GMAIL_SMTP_HOST", "GMAIL_SMTP_PORT", "GITHUB_TOKEN", "NOTION_TOKEN",
    ].map((name, index) => [name, { v: Buffer.from("opaque-fixture-" + index).toString("base64"), t: "2026-01-02T03:04:05Z" }]));
    const decryptString = vi.fn(fakeSafe().decryptString);
    writeFileSync(file, JSON.stringify({ version: 1, entries: archived }));
    const store = createSecretStore({ file, safeStorage: { ...fakeSafe(), decryptString } });
    expect(Object.keys(store.status().services)).toEqual(["aimagic"]);
    expect(store.env()).toEqual({});
    expect(decryptString).not.toHaveBeenCalled();
    expect(Object.keys(applyPayload(store)).sort()).toEqual(Object.keys(ENV_NAMES).sort());
    for (const service of ["mail", "github", "notion"]) {
      await expect(store.set(service, { token: "synthetic fixture only" })).rejects.toThrow("Unknown service");
      await expect(store.clear(service)).rejects.toThrow("Unknown service");
    }
    expect(JSON.parse(readFileSync(file, "utf8")).entries).toEqual(archived);
    await store.set("aimagic", { token: AIMAGIC_TOKEN, email: "fixture@example.test", liveModels: ["voice-fixture"] });
    expect(applyPayload(store)).toMatchObject({ AIMAGIC_TOKEN, AIMAGIC_EMAIL: "fixture@example.test", COATCARD_LIVE_MODELS: "voice-fixture" });
    const after = JSON.parse(readFileSync(file, "utf8")).entries;
    expect(Object.fromEntries(Object.keys(archived).map(key => [key, after[key]]))).toEqual(archived);
    for (const [buffer] of decryptString.mock.calls) {
      expect(Object.values(archived).map(entry => entry.v)).not.toContain(buffer.toString("base64"));
    }
    await store.clear("aimagic");
    expect(JSON.parse(readFileSync(file, "utf8")).entries).toEqual(archived);
    expect(store.env()).toEqual({});
  });

  it("refuses to store when encryption is unavailable (fail closed), still lets you clear, reports why", async () => {
    const { store, file } = mk({ available: false });
    expect(store.status()).toMatchObject({ available: false, reason: expect.stringMatching(/credential store/) });
    const e: any = await store.set("aimagic", { token: AIMAGIC_TOKEN }).catch((x: unknown) => x);
    expect(e.code).toBe("unavailable");
    expect(e.message).not.toContain(GH);
    expect(existsSync(file)).toBe(false);
    expect(store.env()).toEqual({});
    await expect(store.clear("aimagic")).resolves.toBeTruthy();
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
    await expect(store.set("aimagic", { token: AIMAGIC_TOKEN })).rejects.toThrow(/could not be read/);
    expect(readFileSync(file, "utf8")).toContain('"GITHUB_TOKEN"'); // untouched
    await store.clear("aimagic");
    expect(readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(true);
    await store.set("aimagic", { token: AIMAGIC_TOKEN });
    expect(store.env()).toEqual({ AIMAGIC_TOKEN });
    // wrong shape / unknown names are corruption too
    writeFileSync(file, JSON.stringify({ version: 1, entries: { GITHUB_TOKEN: { v: "x", t: "t", extra: 1 } } }));
    expect(store.status()).toMatchObject({ corrupt: true });
    // a ciphertext that cannot be decrypted is skipped, not leaked
    writeFileSync(file, JSON.stringify({ version: 1, entries: { GITHUB_TOKEN: { v: "!!notbase64", t: "t" } } }));
    expect(Object.keys(store.status().services)).toEqual(["aimagic"]);
    expect(store.env()).toEqual({});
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
    expect(s.store.status().services.aimagic.configured).toBe(false);
  });

  it("set/clear: strict schemas, friendly errors, no secret in any reply, apply called, apply failure does not fail the save", async () => {
    const s = setup();
    const ok = await s.call("secrets_set", { service: "aimagic", fields: { token: AIMAGIC_TOKEN } });
    expect(ok).toMatchObject({ ok: true, status: { configured: true, masked: "te***90" } });
    noSecrets(ok);
    expect(s.apply).toHaveBeenCalledTimes(1);
    for (const bad of [{ service: "aimagic", fields: { token: AIMAGIC_TOKEN }, extra: 1 }, { service: "x", fields: {} }, null, "str", { service: "github" }, { fields: {} }]) {
      const r = await s.call("secrets_set", bad);
      expect(r).toEqual({ ok: false, error: "Invalid request." });
    }
    const invalid = await s.call("secrets_set", { service: "aimagic", fields: { token: "short" } });
    expect(invalid.ok).toBe(false);
    noSecrets(invalid);
    expect(await s.call("secrets_clear", { service: "aimagic", extra: 1 })).toEqual({ ok: false, error: "Invalid request." });
    const cleared = await s.call("secrets_clear", { service: "aimagic" });
    expect(cleared).toMatchObject({ ok: true, status: { configured: false } });
    const st = await s.call("secrets_status");
    noSecrets(st);
    const flaky = setup(vi.fn(async () => { throw new Error(`boom ${GH}`); }));
    const r = await flaky.call("secrets_set", { service: "aimagic", fields: { models: ["fixture"] } });
    expect(r).toMatchObject({ ok: true, applied: false });
    noSecrets(r);
    const un = createSecretStore({ file: join(tmp(), "x.json"), safeStorage: fakeSafe(false) });
    const h = new Map<string, any>();
    registerSecretsIpc({ ipcMain: { handle: (c: string, f: any) => h.set(c, f) }, guard: () => {}, store: un, apply: async () => {} });
    const refused = await h.get("secrets_set")({}, { service: "aimagic", fields: { token: AIMAGIC_TOKEN } });
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/credential store/) });
    noSecrets(refused);
  });
  it("rejects direct provider writes and clear requests at the public bridge without applying anything", async () => {
    const s = setup();
    for (const service of ["gmail", "mail", "github", "notion"]) {
      expect(await s.call("secrets_set", { service, fields: { token: "retired fixture" } })).toEqual({ ok: false, error: "Invalid request." });
      expect(await s.call("secrets_clear", { service })).toEqual({ ok: false, error: "Invalid request." });
    }
    const status = await s.call("secrets_status");
    expect(Object.keys(status.services)).toEqual(["aimagic"]);
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.store.env()).toEqual({});
  });
});

describe("OTP encrypted storage write preflight", () => {
  it("allows a missing first-run vault and removes the throwaway non-secret probe", () => {
    const dir = tmp();
    const file = join(dir, "nested", "first-run.json");
    const {store} = mk({file});
    expect(store.checkOtpWrite()).toEqual({ok:true});
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(join(dir,"nested"))).toEqual([]);
  });

  it("never modifies malformed or unreadable vault bytes", async () => {
    const raw = "{ synthetic malformed vault";
    const {store,file}=mk();
    writeFileSync(file,raw);
    expect(store.checkOtpWrite()).toMatchObject({ok:false,code:"STORAGE_CORRUPT"});
    expect(readFileSync(file,"utf8")).toBe(raw);
    const second = mk();
    await second.store.set("aimagic",{token:AIMAGIC_TOKEN});
    const original=readFileSync(second.file,"utf8");
    const storeWithBrokenRead=createSecretStore({file:second.file,safeStorage:{...fakeSafe(),decryptString(){throw new Error("fake unavailable key");}}});
    expect(storeWithBrokenRead.checkOtpWrite()).toMatchObject({ok:false,code:"STORAGE_CORRUPT"});
    expect(readFileSync(second.file,"utf8")).toBe(original);
  });

  it("reports a protected filesystem failure without rewriting the saved record", async () => {
    const {store,file}=mk();
    await store.set("aimagic",{token:AIMAGIC_TOKEN});
    const original=readFileSync(file,"utf8");
    const open = fs.openSync;
    const check = vi.spyOn(fs,"openSync").mockImplementation((...args:Parameters<typeof fs.openSync>)=>{
      if (String(args[0]).includes(".otp-check-")) throw new Error("synthetic access denied");
      return open(...args);
    });
    try {
      expect(store.checkOtpWrite()).toMatchObject({ok:false,code:"STORAGE_UNWRITABLE"});
      expect(readFileSync(file,"utf8")).toBe(original);
    } finally { check.mockRestore(); }
  });
});
