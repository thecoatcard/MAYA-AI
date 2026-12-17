// First-party AiMagic connection check. External app connections have no direct probe.
import { checkAiMagicToken } from "@coatcard/models";
import type { Probes } from "./connections.js";

export interface ProbeDeps {
  env?: NodeJS.ProcessEnv;
  checkAiMagic?: (token: string, baseUrl: string | undefined, signal: AbortSignal) => Promise<unknown>;
}

export function realProbes(_cwd: () => string, deps: ProbeDeps = {}): Probes {
  const env = () => deps.env ?? process.env;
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
        const status = (e as { status?: number })?.status;
        throw new Error(status === 401 || status === 403 ? "AiMagic session expired. Sign in again."
          : status === 429 ? "AiMagic quota limit reached right now."
          : signal.aborted ? "The request timed out." : "Could not reach AiMagic backend.");
      }
    },
  };
}
