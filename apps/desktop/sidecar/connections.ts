import { redactSecrets } from "@coatcard/tools-fs";
import { maskSecret, type Source } from "./secrets.js";

export const CONNECTION_IDS = ["aimagic", "github", "notion", "gmail"] as const;
export type ConnectionId = (typeof CONNECTION_IDS)[number];
export interface ConnectionStatus {
  id: ConnectionId; name: string; configured: boolean; detail: string;
  /** Where the credential comes from: stored by the app ("app") or the environment/.env ("env"). Absent when not configured. */
  source?: Source;
  /** First 2 / last 2 characters ('ab***yz') or '����'; never the value. gemini: the first key; gmail: the app password. */
  masked?: string;
  /** gemini: one entry per key (index = position, usable with connections.test {service:"gemini", index}). */
  keys?: { index: number; masked: string; source: Source }[];
  /** gmail: the mailbox address (not a secret). */
  user?: string;
}
export interface TestResult { ok: boolean; message: string; /** Same text as `message`; the field the Settings UI reads. */ detail?: string; code?: "TIMEOUT" | "NOT_CONFIGURED" | "UNAVAILABLE" | "FAILED" }
/** Options of a user-initiated test (gemini: which key). */
export interface TestOptions { index?: number }
/** Resolves the source of an env name ("app" = stored by the desktop app). */
export type SourceOf = (name: string) => Source | undefined;
/** A read-only probe. Resolves with a short, FIXED success message (never remote data); throws on failure. */
export type Probe = (signal: AbortSignal, opts?: TestOptions) => Promise<string>;
export type Probes = Partial<Record<ConnectionId, Probe>>;

export const TEST_TIMEOUT_MS = 15_000;
const NAMES: Record<ConnectionId, string> = { aimagic: "AiMagic", github: "GitHub", notion: "Notion", gmail: "Gmail" };

/** Derived ONLY from env presence. Secrets are never included; only account email is shown. */
export function connectionStatus(env: NodeJS.ProcessEnv = process.env, sourceOf: SourceOf = (n) => (env[n]?.trim() ? "env" : undefined)): ConnectionStatus[] {
  const token = (env.AIMAGIC_TOKEN ?? "").trim();
  const aimagicEmail = (env.AIMAGIC_EMAIL ?? "").trim().slice(0, 120).replace(/[^\w.+@-]/g, "");
  const aimagicSrc = sourceOf("AIMAGIC_TOKEN");
  const extra = (name: string, v: string | undefined) => { const s = sourceOf(name); return s && v?.trim() ? { source: s, masked: maskSecret(v) } : {}; };
  const user = (env.GMAIL_USER ?? "").trim();
  const hasPw = !!(env.GMAIL_APP_PASSWORD ?? "").trim();
  const safeUser = user.slice(0, 120).replace(/[^\w.+@-]/g, "");
  return [
    {
      id: "aimagic",
      name: NAMES.aimagic,
      configured: token.length > 0,
      detail: token ? (aimagicEmail ? `Signed in as ${aimagicEmail}` : "Signed in") : "Not signed in",
      ...(aimagicEmail ? { user: aimagicEmail } : {}),
      ...(token && aimagicSrc ? { source: aimagicSrc, masked: maskSecret(token) } : {}),
    },
    { id: "github", name: NAMES.github, configured: !!env.GITHUB_TOKEN?.trim(), detail: env.GITHUB_TOKEN?.trim() ? "token set" : "GITHUB_TOKEN not set", ...extra("GITHUB_TOKEN", env.GITHUB_TOKEN) },
    { id: "notion", name: NAMES.notion, configured: !!env.NOTION_TOKEN?.trim(), detail: env.NOTION_TOKEN?.trim() ? "token set" : "NOTION_TOKEN not set", ...extra("NOTION_TOKEN", env.NOTION_TOKEN) },
    {
      id: "gmail", name: NAMES.gmail, configured: !!user && hasPw, ...(safeUser ? { user: safeUser } : {}), ...(hasPw ? extra("GMAIL_APP_PASSWORD", env.GMAIL_APP_PASSWORD) : {}),
      detail: user && hasPw ? `${safeUser} configured` : user ? "GMAIL_APP_PASSWORD not set" : "GMAIL_USER / GMAIL_APP_PASSWORD not set",
    },
  ];
}

export async function testConnection(id: ConnectionId, probes: Probes, env: NodeJS.ProcessEnv = process.env, timeoutMs = TEST_TIMEOUT_MS, opts: TestOptions = {}): Promise<TestResult> {
  const st = connectionStatus(env).find((s) => s.id === id)!;
  if (!st.configured) return { ok: false, code: "NOT_CONFIGURED", message: `${st.name} is not configured (${st.detail}).` };
  const probe = probes[id];
  if (!probe) return { ok: false, code: "UNAVAILABLE", message: `No test available for ${st.name}.` };
  // Mail servers echo app passwords with or without the spaces Google displays: mask both forms.
  const pw = env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  const red = pw ? { ...env, GMAIL_APP_PASSWORD_COMPACT: pw } : env;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const msg = await Promise.race([
      probe(ctrl.signal, opts),
      new Promise<never>((_, rej) => { timer = setTimeout(() => { ctrl.abort(); rej(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs); }),
    ]);
    return { ok: true, message: redactSecrets(String(msg), red).slice(0, 300) };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    return { ok: false, code: ctrl.signal.aborted ? "TIMEOUT" : "FAILED", message: redactSecrets(raw, red).replace(/\s+/g, " ").slice(0, 300) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
