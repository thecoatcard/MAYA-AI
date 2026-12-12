// Secrets applied by the Electron main process (encrypted store -> `secrets.apply` over the sidecar's stdin).
// The sidecar never stores them and never sends them anywhere: they become process.env values (so the existing
// GEMINI_API_KEYS / GITHUB_TOKEN / ... readers work unchanged), are registered for redaction, and are reported to the UI
// only as {configured, masked, source}. Values stored by the app override the same names from .env; clearing restores
// whatever .env provided.
import { z } from "zod";
import { registerSecret } from "@coatcard/core";

/** Env names the app may set (and which of them are secret). Keep in sync with apps/desktop/electron/secretStore.mjs (a test pins it). */
export const APP_ENV_NAMES = {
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
} as const satisfies Record<string, boolean>;
export type AppEnvName = keyof typeof APP_ENV_NAMES;
const isName = (n: string): n is AppEnvName => Object.hasOwn(APP_ENV_NAMES, n);

/** 'ab***yz' (first 2 / last 2) for long values, '••••' otherwise. */
export function maskSecret(v: string | undefined): string {
  const s = (v ?? "").trim();
  return s.length >= 12 ? `${s.slice(0, 2)}***${s.slice(-2)}` : "••••";
}

export const applySchema = z.object({
  env: z.record(z.string().max(64), z.string().max(4000).regex(/^[^\0\r\n]*$/).nullable()),
}).strict();

export type Source = "app" | "env";

export class SecretsApplier {
  private app = new Set<string>();
  private baseline = new Map<string, string | undefined>();
  constructor(private env: NodeJS.ProcessEnv = process.env, private onChange?: (names: string[]) => void) {}

  /** Where the value of `name` comes from (undefined = not set at all). */
  sourceOf(name: string): Source | undefined {
    if (!this.env[name]?.trim()) return undefined;
    return this.app.has(name) ? "app" : "env";
  }

  /** Apply {NAME: value | null}. null = the app no longer stores it (the .env value, if any, comes back). Throws a short error for anything off-list. */
  apply(raw: unknown): { applied: number } {
    const parsed = applySchema.safeParse(raw);
    if (!parsed.success) throw new Error("invalid secrets.apply payload");
    const entries = Object.entries(parsed.data.env);
    for (const [n] of entries) if (!isName(n)) throw new Error("unknown secret name");
    const changed: string[] = [];
    for (const [name, value] of entries) {
      const maskedLogout = value === "" && (name === "AIMAGIC_TOKEN" || name === "AIMAGIC_EMAIL");
      if (value === null || (!maskedLogout && value.trim() === "")) {
        if (!this.app.has(name)) continue;
        const base = this.baseline.get(name);
        if (base === undefined) delete this.env[name]; else this.env[name] = base;
        this.app.delete(name);
        changed.push(name);
        continue;
      }
      if (this.env[name] === value && this.app.has(name)) continue;
      if (!this.baseline.has(name)) this.baseline.set(name, this.env[name]);
      this.env[name] = value;
      this.app.add(name);
      if (!maskedLogout && APP_ENV_NAMES[name as AppEnvName]) registerSecret(value.trim());
      changed.push(name);
    }
    if (changed.length) this.onChange?.(changed);
    return { applied: changed.length };
  }
}

/** Reply of the renderer-facing `secrets.*` RPCs: this process cannot store secrets; the desktop app does it through its own IPC. */
export const SECRETS_UNAVAILABLE = { available: false as const, reason: "Saving keys needs the desktop app (secure storage). Put them in .env instead." };
