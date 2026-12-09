/**
 * Client-side validation of the Connections forms. It mirrors electron/secretStore.mjs (which is the real gate) so a typo is caught
 * before the round trip. Messages never echo the value typed. Pure, unit tested.
 */
export const MAX_GEMINI_KEYS = 10;
export const MAX_MODELS = 12;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const NOCTL = /^[^\u0000-\u001f\u007f]*$/;
const API_KEY = /^[A-Za-z0-9._-]{20,200}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,80}$/;
const TOKEN = /^[A-Za-z0-9_.-]{20,255}$/;
const USER = /^[^\s<>"'`\\]+$/;

export type Result<T> = { ok: true; fields: T } | { ok: false; error: string };
const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });

export function validateApiKey(v: string, existingCount = 0): Result<{ keys: string[] }> {
  const k = v.trim();
  if (!k) return bad("Paste an API key first.");
  if (/\s/.test(k)) return bad("The key must not contain spaces.");
  if (!API_KEY.test(k)) return bad("That does not look like an API key (20 to 200 letters, digits, dots, dashes or underscores).");
  if (existingCount >= MAX_GEMINI_KEYS) return bad(`You can store up to ${MAX_GEMINI_KEYS} keys. Remove one first.`);
  return { ok: true, fields: { keys: [k] } };
}

export function validateToken(v: string, what = "token"): Result<{ token: string }> {
  const t = v.trim();
  if (!t) return bad(`Paste the ${what} first.`);
  if (/\s/.test(t)) return bad(`The ${what} must not contain spaces.`);
  if (!TOKEN.test(t)) return bad(`That does not look like a ${what} (20 to 255 letters, digits, dots, dashes or underscores).`);
  return { ok: true, fields: { token: t } };
}

/** "a, b  c\nd" -> ["a","b","c","d"]. */
export function parseList(text: string): string[] { return text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean); }

export function validateModels(text: string, label = "Models"): Result<{ list: string[] | null }> {
  const list = parseList(text);
  if (list.length === 0) return { ok: true, fields: { list: null } }; // empty = back to the defaults
  if (list.length > MAX_MODELS) return bad(`${label}: at most ${MAX_MODELS} names.`);
  const wrong = list.find((m) => !MODEL.test(m));
  if (wrong !== undefined) return bad(`${label}: "${wrong.slice(0, 24)}" is not a valid model name.`);
  return { ok: true, fields: { list: [...new Set(list)] } };
}

export function validateDecisionModel(text: string): Result<{ value: string | null }> {
  const t = text.trim();
  if (!t) return { ok: true, fields: { value: null } };
  if (!MODEL.test(t)) return bad("Decision model: not a valid model name.");
  return { ok: true, fields: { value: t } };
}

export type MailProvider = "gmail" | "outlook" | "custom";
export const MAIL_DEFAULTS: Record<Exclude<MailProvider, "custom">, { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }> = {
  gmail: { imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  outlook: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
};
export interface MailForm { provider: MailProvider; user: string; appPassword: string; imapHost: string; imapPort: string; smtpHost: string; smtpPort: string }
export interface MailFields { provider: MailProvider; user?: string; appPassword?: string; imapHost?: string; imapPort?: number; smtpHost?: string; smtpPort?: number }

const parsePort = (s: string, label: string): { port?: number; error?: string } => {
  const t = s.trim();
  if (!t) return {};
  if (!/^\d{1,5}$/.test(t)) return { error: `${label} port must be a number from 1 to 65535.` };
  const n = Number(t);
  return n >= 1 && n <= 65535 ? { port: n } : { error: `${label} port must be a number from 1 to 65535.` };
};

/** `hasPassword`: a password is already stored, so leaving the field empty keeps it. */
export function validateMail(f: MailForm, hasPassword: boolean): Result<MailFields> {
  const out: MailFields = { provider: f.provider };
  const user = f.user.trim();
  if (user.length < 3 || user.length > 254 || !USER.test(user) || !user.includes("@")) return bad("Enter the full email address, for example name@example.com.");
  out.user = user;
  const pw = f.appPassword.trim();
  if (pw) {
    if (pw.length < 8) return bad("The app password is too short (8 characters or more).");
    if (pw.length > 200 || !NOCTL.test(pw)) return bad("The app password contains characters that are not allowed.");
    out.appPassword = pw;
  } else if (!hasPassword) return bad("Enter the app password.");
  if (f.provider === "custom") {
    const ih = f.imapHost.trim(), sh = f.smtpHost.trim();
    if (!ih || !HOST.test(ih)) return bad("IMAP host: enter a host name such as imap.example.com (no https://, path or spaces).");
    if (!sh || !HOST.test(sh)) return bad("SMTP host: enter a host name such as smtp.example.com (no https://, path or spaces).");
    const ip = parsePort(f.imapPort, "IMAP"), sp = parsePort(f.smtpPort, "SMTP");
    if (ip.error) return bad(ip.error);
    if (sp.error) return bad(sp.error);
    out.imapHost = ih; out.smtpHost = sh;
    if (ip.port) out.imapPort = ip.port;
    if (sp.port) out.smtpPort = sp.port;
  }
  return { ok: true, fields: out };
}

/** 'ab***yz' for long values, '••••' otherwise (same rule as the main process). */
export const maskSecret = (v: string): string => { const s = v.trim(); return s.length >= 12 ? `${s.slice(0, 2)}***${s.slice(-2)}` : "••••"; };
