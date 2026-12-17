import { redactSecrets } from "@coatcard/tools-fs";
import { maskSecret, type Source } from "./secrets.js";

export const CONNECTION_IDS = ["aimagic"] as const;
export type ConnectionId = (typeof CONNECTION_IDS)[number];
export interface ConnectionStatus {
  id: ConnectionId;
  name: string;
  configured: boolean;
  detail: string;
  /** The credential source and masked value only, never the token itself. */
  source?: Source;
  masked?: string;
  user?: string;
}
export interface TestResult { ok: boolean; message: string; detail?: string; code?: "TIMEOUT" | "NOT_CONFIGURED" | "UNAVAILABLE" | "FAILED" }
export type SourceOf = (name: string) => Source | undefined;
export type Probe = (signal: AbortSignal) => Promise<string>;
export type Probes = Partial<Record<ConnectionId, Probe>>;

export const TEST_TIMEOUT_MS = 15_000;

/** This surface reports only the AiMagic session. Provider authorization belongs to Composio. */
export function connectionStatus(env: NodeJS.ProcessEnv = process.env, sourceOf: SourceOf = (n) => (env[n]?.trim() ? "env" : undefined)): ConnectionStatus[] {
  const token = (env.AIMAGIC_TOKEN ?? "").trim();
  const user = (env.AIMAGIC_EMAIL ?? "").trim().slice(0, 120).replace(/[^\w.+@-]/g, "");
  const source = sourceOf("AIMAGIC_TOKEN");
  return [{
    id: "aimagic",
    name: "AiMagic",
    configured: token.length > 0,
    detail: token ? (user ? `Signed in as ${user}` : "Signed in") : "Not signed in",
    ...(user ? { user } : {}),
    ...(token && source ? { source, masked: maskSecret(token) } : {}),
  }];
}

export async function testConnection(id: ConnectionId, probes: Probes, env: NodeJS.ProcessEnv = process.env, timeoutMs = TEST_TIMEOUT_MS): Promise<TestResult> {
  const status = connectionStatus(env).find(s => s.id === id);
  if (!status) return { ok: false, code: "UNAVAILABLE", message: "Use Composio to connect external apps." };
  if (!status.configured) return { ok: false, code: "NOT_CONFIGURED", message: `${status.name} is not configured (${status.detail}).` };
  const probe = probes[id];
  if (!probe) return { ok: false, code: "UNAVAILABLE", message: `No test available for ${status.name}.` };
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const msg = await Promise.race([
      probe(ctrl.signal),
      new Promise<never>((_, rej) => { timer = setTimeout(() => { ctrl.abort(); rej(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs); }),
    ]);
    return { ok: true, message: redactSecrets(String(msg), env).slice(0, 300) };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    return { ok: false, code: ctrl.signal.aborted ? "TIMEOUT" : "FAILED", message: redactSecrets(raw, env).replace(/\s+/g, " ").slice(0, 300) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
