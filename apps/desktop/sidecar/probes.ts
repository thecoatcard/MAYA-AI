// Read-only connection probes, started only by an explicit user click (connections.test). Each resolves with a FIXED
// message (never remote data) or throws a short message that never contains a credential. Nothing here sends mail or writes.
//   gemini  models.list(pageSize 1) with the chosen key (no generation)      github  GET /user
//   notion  GET /users/me                                                    mail    IMAP login + logout (no mailbox opened)
import { checkAiMagicToken } from "@coatcard/models";
import { checkMailLogin } from "@coatcard/tools-gmail";
import type { Probes } from "./connections.js";

export interface ProbeDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  checkAiMagic?: (token: string, baseUrl: string | undefined, signal: AbortSignal) => Promise<unknown>;
  checkMail?: () => Promise<void>;
}

async function get(f: typeof fetch, url: string, headers: Record<string, string>, signal: AbortSignal, who: string): Promise<void> {
  let res: Response;
  try { res = await f(url, { method: "GET", headers: { "User-Agent": "coatcard-desktop", ...headers }, signal, redirect: "error" }); }
  catch { throw new Error(signal.aborted ? "The request timed out." : `Could not reach ${who}.`); }
  if (res.status === 401 || res.status === 403) throw new Error(`${who} rejected the token (HTTP ${res.status}).`);
  if (!res.ok) throw new Error(`${who} answered HTTP ${res.status}.`);
  try { await res.body?.cancel(); } catch { /* ignore */ }
}

export function realProbes(_cwd: () => string, deps: ProbeDeps = {}): Probes {
  const env = () => deps.env ?? process.env;
  const f = () => deps.fetch ?? fetch;
  return {
    async aimagic(signal) {
      const token = (env().AIMAGIC_TOKEN ?? "").trim();
      if (!token) throw new Error("Sign in to AiMagic first.");
      const baseUrl = env().AIMAGIC_BASE_URL?.trim() || undefined;
      try {
        const quota = (await (deps.checkAiMagic ?? checkAiMagicToken)(token, baseUrl, signal)) as { plan?: string; remaining?: number | null; limit?: number | null } | null;
        if (quota && quota.limit !== null && quota.limit !== undefined) {
          return `AiMagic connected (${quota.plan ?? "free"} plan, ${quota.remaining ?? 0}/${quota.limit} remaining today).`;
        }
        return `AiMagic connected (${quota?.plan ?? "active"} plan).`;
      } catch (e) {
        const s = (e as { status?: number })?.status;
        throw new Error(
          s === 401 || s === 403
            ? "AiMagic session expired. Sign in again."
            : s === 429
              ? "AiMagic quota limit reached right now."
              : signal.aborted
                ? "The request timed out."
                : "Could not reach AiMagic backend.",
        );
      }
    },
    async github(signal) {
      const t = env().GITHUB_TOKEN?.trim();
      if (!t) throw new Error("GITHUB_TOKEN is not set.");
      await get(f(), "https://api.github.com/user", { Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json" }, signal, "GitHub");
      return "GitHub token accepted.";
    },
    async notion(signal) {
      const t = env().NOTION_TOKEN?.trim();
      if (!t) throw new Error("NOTION_TOKEN is not set.");
      await get(f(), "https://api.notion.com/v1/users/me", { Authorization: `Bearer ${t}`, "Notion-Version": "2022-06-28" }, signal, "Notion");
      return "Notion token accepted.";
    },
    async gmail(signal) {
      try { await Promise.race([(deps.checkMail ?? checkMailLogin)(), new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(new Error("timed out")), { once: true }))]); }
      catch (e) { throw new Error(`Mail login failed: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 120)}`); } // IMAP error text; the caller redacts secrets
      return "Mail login succeeded.";
    },
  };
}
