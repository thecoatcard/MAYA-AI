// Encrypted secret store owned by the Electron main process (never the renderer, never the sidecar's disk).
//
// File: <userData>/secrets.json  {version:1, entries:{ENV_NAME:{v:<base64 safeStorage ciphertext>, t:<ISO time>}}}
// Names are plain, values are encrypted with Electron's safeStorage (DPAPI / Keychain / libsecret). If encryption is not
// available the store refuses to save and asks you to enable secure storage. A corrupted file fails closed (nothing is loaded and
// nothing is overwritten until the user clears it). The renderer only ever receives {configured, masked, updatedAt}
// plus non-secret settings (mail address, hosts, ports, model names).
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Env names the app may store (true = secret). Keep in sync with sidecar/secrets.ts (a test pins it). */
export const ENV_NAMES = {
  AIMAGIC_TOKEN: true,
  AIMAGIC_EMAIL: false,
  AIMAGIC_BASE_URL: false,
  COATCARD_MODELS: false,
  COATCARD_LIVE_MODELS: false,
  COATCARD_DECISION_MODEL: false,
  COATCARD_MAIL_PROVIDER: false,
  GMAIL_USER: false,
  GMAIL_APP_PASSWORD: true,
  GMAIL_IMAP_HOST: false,
  GMAIL_IMAP_PORT: false,
  GMAIL_SMTP_HOST: false,
  GMAIL_SMTP_PORT: false,
  GITHUB_TOKEN: true,
  NOTION_TOKEN: true,
};
export const SERVICES = ["aimagic", "mail", "github", "notion"];
const SERVICE_NAMES = {
  aimagic: ["AIMAGIC_TOKEN", "AIMAGIC_EMAIL", "AIMAGIC_BASE_URL", "COATCARD_MODELS", "COATCARD_LIVE_MODELS", "COATCARD_DECISION_MODEL"],
  mail: ["COATCARD_MAIL_PROVIDER", "GMAIL_USER", "GMAIL_APP_PASSWORD", "GMAIL_IMAP_HOST", "GMAIL_IMAP_PORT", "GMAIL_SMTP_HOST", "GMAIL_SMTP_PORT"],
  github: ["GITHUB_TOKEN"],
  notion: ["NOTION_TOKEN"],
};
export const MAX_GEMINI_KEYS = 10;
export const MAIL_PROVIDERS = {
  gmail: { imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  outlook: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
  custom: {},
};

/** A short, user-safe problem. Messages are fixed text: they never contain input values. */
export class SecretError extends Error {
  constructor(message, code = "invalid") { super(message); this.name = "SecretError"; this.code = code; }
}

/** 'ab***yz' (first 2 / last 2) for long values, '••••' otherwise. */
export const maskSecret = (v) => { const s = String(v ?? "").trim(); return s.length >= 12 ? `${s.slice(0, 2)}***${s.slice(-2)}` : "••••"; };

// ---- validation (strict: unknown fields are rejected) ----
const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const NOCTL = /^[^\u0000-\u001f\u007f]*$/;
const apiKey = z.string().trim().regex(/^[A-Za-z0-9._-]{20,200}$/);
const modelName = z.string().trim().regex(/^[A-Za-z0-9._:/-]{1,80}$/);
const modelList = z.array(modelName).max(12).nullable();
const token = z.string().trim().regex(/^[A-Za-z0-9_.-]{20,255}$/);
const host = z.string().trim().regex(HOST);
const port = z.number().int().min(1).max(65535);
export const fieldSchemas = {
  aimagic: z.object({
    token: z.string().trim().min(10).max(4000).nullable().optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    baseUrl: z.string().trim().url().max(300).nullable().optional(),
    models: modelList.optional(),
    liveModels: modelList.optional(),
    decisionModel: modelName.nullable().optional(),
  }).strict(),
  mail: z.object({
    provider: z.enum(["gmail", "outlook", "custom"]).optional(),
    user: z.string().trim().min(3).max(254).regex(/^[^\s<>"'`\\]+$/).optional(),
    appPassword: z.string().trim().min(8).max(200).regex(NOCTL).optional(),
    imapHost: host.optional(),
    imapPort: port.optional(),
    smtpHost: host.optional(),
    smtpPort: port.optional(),
  }).strict(),
  github: z.object({ token }).strict(),
  notion: z.object({ token }).strict(),
};
export const setSchema = z.object({ service: z.enum(SERVICES), fields: z.record(z.string(), z.unknown()) }).strict();
export const clearSchema = z.object({ service: z.enum(SERVICES) }).strict();

const fileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), z.object({ v: z.string().max(20000), t: z.string().max(40) }).strict()),
}).strict();

const fieldNames = (issues) => [...new Set(issues.map((i) => String(i.path?.[0] ?? "fields")))].slice(0, 6).join(", ");

/**
 * @param {{ file: string, safeStorage: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string, getSelectedStorageBackend?(): string } | null | undefined, now?: () => Date }} o
 */
export function createSecretStore({ file, safeStorage, now = () => new Date() }) {
  let chain = Promise.resolve();
  const serial = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };

  const availability = () => {
    try {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return { available: false, reason: "Secure storage is unavailable. Enable your system credential store and restart Coatcard to sign in." };
      if (safeStorage.getSelectedStorageBackend?.() === "basic_text") return { available: false, reason: "No system keyring was found. Enable your system credential store and restart Coatcard to sign in." };
      return { available: true };
    } catch { return { available: false, reason: "Secure storage is unavailable. Enable your system credential store and restart Coatcard to sign in." }; }
  };

  /** @returns {{ corrupt: boolean, entries: Record<string, {v:string,t:string}> }} */
  const load = () => {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e?.code === "ENOENT") return { corrupt: false, entries: {} }; return { corrupt: true, entries: {} }; }
    try {
      const j = fileSchema.parse(JSON.parse(text));
      const entries = {};
      for (const [k, v] of Object.entries(j.entries)) if (Object.hasOwn(ENV_NAMES, k)) entries[k] = v;
      return { corrupt: false, entries };
    } catch { return { corrupt: true, entries: {} }; } // fail closed: load nothing
  };
  const save = (entries) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  };
  const decrypt = (entry) => { try { return safeStorage.decryptString(Buffer.from(entry.v, "base64")); } catch { return undefined; } };
  /** Decrypted view: values by name + names whose ciphertext cannot be read. */
  const read = () => {
    const { corrupt, entries } = load();
    const values = {}; const times = {}; const unreadable = [];
    if (!corrupt && availability().available) for (const [k, e] of Object.entries(entries)) { const v = decrypt(e); if (v === undefined) unreadable.push(k); else { values[k] = v; times[k] = e.t; } }
    return { corrupt, entries, values, times, unreadable };
  };
  const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
  const latest = (times, names) => names.map((n) => times[n]).filter(Boolean).sort().at(-1) ?? null;

  const serviceStatus = (svc, values, times) => {
    const names = SERVICE_NAMES[svc];
    const updatedAt = latest(times, names);
    if (svc === "aimagic") {
      return {
        configured: !!values.AIMAGIC_TOKEN,
        email: values.AIMAGIC_EMAIL ?? null,
        baseUrl: values.AIMAGIC_BASE_URL ?? "https://aimagicbackend.onrender.com",
        masked: values.AIMAGIC_TOKEN ? maskSecret(values.AIMAGIC_TOKEN) : null,
        models: list(values.COATCARD_MODELS),
        liveModels: list(values.COATCARD_LIVE_MODELS),
        decisionModel: values.COATCARD_DECISION_MODEL ?? null,
        updatedAt,
      };
    }
    if (svc === "mail") {
      const provider = values.COATCARD_MAIL_PROVIDER ?? "gmail";
      return { configured: !!values.GMAIL_USER && !!values.GMAIL_APP_PASSWORD, provider, user: values.GMAIL_USER ?? null, masked: values.GMAIL_APP_PASSWORD ? maskSecret(values.GMAIL_APP_PASSWORD) : null, imapHost: values.GMAIL_IMAP_HOST ?? null, imapPort: values.GMAIL_IMAP_PORT ? Number(values.GMAIL_IMAP_PORT) : null, smtpHost: values.GMAIL_SMTP_HOST ?? null, smtpPort: values.GMAIL_SMTP_PORT ? Number(values.GMAIL_SMTP_PORT) : null, updatedAt };
    }
    const name = SERVICE_NAMES[svc][0];
    return { configured: !!values[name], masked: values[name] ? maskSecret(values[name]) : null, updatedAt };
  };

  const statusNow = () => {
    const a = availability();
    if (!a.available) return { ...a, services: {} };
    const { corrupt, values, times, unreadable } = read();
    const services = Object.fromEntries(SERVICES.map((s) => [s, serviceStatus(s, values, times)]));
    return { available: true, ...(corrupt ? { corrupt: true, reason: "The saved keys could not be read. Clear them to start over." } : {}), ...(unreadable.length ? { unreadable: true } : {}), services };
  };

  /** Merge validated fields of one service into plaintext values; returns {name: value|null}. */
  const plan = (svc, fields, values) => {
    const parsed = fieldSchemas[svc].safeParse(fields);
    if (!parsed.success) throw new SecretError(`Invalid ${svc} settings (${fieldNames(parsed.error.issues)}).`);
    const f = parsed.data;
    const out = {};
    if (svc === "aimagic") {
      if (f.token !== undefined) out.AIMAGIC_TOKEN = f.token;
      if (f.email !== undefined) out.AIMAGIC_EMAIL = f.email;
      if (f.baseUrl !== undefined) out.AIMAGIC_BASE_URL = f.baseUrl;
      if (f.models !== undefined) out.COATCARD_MODELS = f.models?.length ? f.models.join(",") : null;
      if (f.liveModels !== undefined) out.COATCARD_LIVE_MODELS = f.liveModels?.length ? f.liveModels.join(",") : null;
      if (f.decisionModel !== undefined) out.COATCARD_DECISION_MODEL = f.decisionModel;
    } else if (svc === "mail") {
      const provider = f.provider ?? values.COATCARD_MAIL_PROVIDER ?? "gmail";
      const defs = MAIL_PROVIDERS[provider];
      const switched = f.provider !== undefined && f.provider !== (values.COATCARD_MAIL_PROVIDER ?? "gmail"); // another provider: its defaults replace the stored hosts/ports
      const keep = (name, given, def) => (given !== undefined ? String(given) : switched ? (def !== undefined ? String(def) : null) : values[name] ?? (def !== undefined ? String(def) : null));
      out.COATCARD_MAIL_PROVIDER = provider === "gmail" ? null : provider;
      if (f.user !== undefined) out.GMAIL_USER = f.user;
      if (f.appPassword !== undefined) out.GMAIL_APP_PASSWORD = f.appPassword;
      if (provider === "gmail") {
        // Gmail = the tools' built-in defaults: store nothing unless the user typed a host/port explicitly.
        for (const [name, given] of [["GMAIL_IMAP_HOST", f.imapHost], ["GMAIL_IMAP_PORT", f.imapPort], ["GMAIL_SMTP_HOST", f.smtpHost], ["GMAIL_SMTP_PORT", f.smtpPort]]) out[name] = given !== undefined ? String(given) : switched ? null : values[name] ?? null;
      } else {
        out.GMAIL_IMAP_HOST = keep("GMAIL_IMAP_HOST", f.imapHost, defs.imapHost);
        out.GMAIL_IMAP_PORT = keep("GMAIL_IMAP_PORT", f.imapPort, defs.imapPort ?? 993);
        out.GMAIL_SMTP_HOST = keep("GMAIL_SMTP_HOST", f.smtpHost, defs.smtpHost);
        out.GMAIL_SMTP_PORT = keep("GMAIL_SMTP_PORT", f.smtpPort, defs.smtpPort ?? 465);
        if (!out.GMAIL_IMAP_HOST || !out.GMAIL_SMTP_HOST) throw new SecretError("A custom mail provider needs an IMAP host and an SMTP host.");
      }
    } else {
      out[SERVICE_NAMES[svc][0]] = f.token;
    }
    return out;
  };

  return {
    /** {available, reason?, corrupt?, services:{gemini,mail,github,notion}} - never a secret value. */
    status: () => statusNow(),
    availability,
    /** Plaintext {NAME: value} for the sidecar (empty when unavailable or corrupt: fail closed). */
    env: () => (availability().available ? read().values : {}),
    names: () => Object.keys(ENV_NAMES),
    set: (service, fields) => serial(async () => {
      const a = availability();
      if (!a.available) throw new SecretError(a.reason, "unavailable");
      if (!SERVICES.includes(service)) throw new SecretError("Unknown service.");
      const cur = read();
      if (cur.corrupt) throw new SecretError("The saved keys could not be read. Clear them to start over.", "corrupt");
      const change = plan(service, fields, cur.values);
      const entries = { ...cur.entries };
      const t = now().toISOString();
      for (const [name, value] of Object.entries(change)) {
        if (value === null || value === undefined) delete entries[name];
        else entries[name] = { v: safeStorage.encryptString(String(value)).toString("base64"), t };
      }
      save(entries);
      return statusNow().services[service];
    }),
    clear: (service) => serial(async () => {
      if (!SERVICES.includes(service)) throw new SecretError("Unknown service.");
      const { corrupt, entries } = load();
      if (corrupt) { // reset: keep the unreadable file aside, start empty
        try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
        return { configured: false };
      }
      for (const n of SERVICE_NAMES[service]) delete entries[n];
      save(entries);
      return availability().available ? statusNow().services[service] : { configured: false };
    }),
  };
}

/** {NAME: value|null} covering every storable name (null = not stored), the payload of the sidecar's secrets.apply. */
export function applyPayload(store) {
  const env = store.env();
  return Object.fromEntries(Object.keys(ENV_NAMES).map((n) => [n, env[n] ?? null]));
}
