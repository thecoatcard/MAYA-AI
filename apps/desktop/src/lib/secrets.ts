import type { Transport } from "../transport.js";

/**
 * The secret store lives in the Electron main process (`window.coatcard.secrets`); the renderer only ever sees masked values.
 * The mock transport brings its own in-memory implementation (`tp.secrets`). In `dev:web` there is none: the Settings page then
 * shows the read-only `connections.status` and explains the .env file.
 */
export type SecretService = "aimagic" | "mail" | "github" | "notion";
export interface AiMagicStatus { configured: boolean; email: string | null; baseUrl: string; masked: string | null; models: string[]; liveModels: string[]; decisionModel: string | null; updatedAt?: number | string | null }
export interface MailStatus { configured: boolean; provider: "gmail" | "outlook" | "custom"; user: string; masked: string; imapHost: string | null; imapPort: number | null; smtpHost: string | null; smtpPort: number | null; updatedAt?: number | string | null }
export interface TokenStatus { configured: boolean; masked: string; updatedAt?: number | string | null }
export interface SecretsStatus {
  available: boolean; reason?: string; corrupt?: boolean;
  services: { aimagic?: AiMagicStatus; mail?: MailStatus; github?: TokenStatus; notion?: TokenStatus };
}
export type SecretsResult = { ok: true; status?: unknown; applied?: boolean } | { ok: false; error: string };
export interface SecretsApi {
  status(): Promise<SecretsStatus>;
  set(req: { service: SecretService; fields: Record<string, unknown> }): Promise<SecretsResult>;
  clear(req: { service: SecretService }): Promise<SecretsResult>;
}

/** The bridge to use: the mock's, else Electron's, else none (dev:web). */
export function getSecretsApi(tp: Pick<Transport, "secrets">): SecretsApi | null {
  if (tp.secrets) return tp.secrets;
  const s = typeof window !== "undefined" ? (window as any).coatcard?.secrets : undefined;
  return s && typeof s.status === "function" && typeof s.set === "function" && typeof s.clear === "function" ? (s as SecretsApi) : null;
}

/** What the sidecar reports per connection (`connections.status`). */
export interface ConnStatus {
  id: string; name: string; configured: boolean; detail?: string; source?: "app" | "env"; masked?: string; user?: string;
  keys?: { index: number; masked: string; source: "app" | "env" }[];
}
export type Badge = { tone: "ok" | "off" | "env"; label: string };
/** Connected (stored in the app) / From .env / Not configured. */
export function badgeOf(c: Pick<ConnStatus, "configured" | "source"> | undefined): Badge {
  if (!c || !c.configured) return { tone: "off", label: "Not configured" };
  return c.source === "env" ? { tone: "env", label: "From .env" } : { tone: "ok", label: "Connected" };
}

/** Which `connections.status` entry belongs to a settings service. */
export const CONN_ID: Record<SecretService, string> = { aimagic: "aimagic", mail: "gmail", github: "github", notion: "notion" };
export const ENV_NAMES: Record<SecretService, string> = { aimagic: "AIMAGIC_TOKEN", mail: "GMAIL_USER and GMAIL_APP_PASSWORD", github: "GITHUB_TOKEN", notion: "NOTION_TOKEN" };
