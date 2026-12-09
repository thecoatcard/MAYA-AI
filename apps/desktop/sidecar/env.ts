/** Env-derived settings. Never returns key values, only counts and model names. */
const split = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// Keep in sync with geminiPoolFromEnv (packages/models) and liveOptionsFromEnv (packages/voice); a test pins the live default.
export const DEFAULT_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
export const DEFAULT_LIVE_MODELS = ["gemini-3.8-live", "gemini-3.8-live-extended-thinking"];

export interface Settings { models: string[]; liveModels: string[]; keyCount: number; signedIn: boolean; email: string | null }

export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  const models = split(env.COATCARD_MODELS);
  const live = split(env.COATCARD_LIVE_MODELS);
  const signedIn = !!(env.AIMAGIC_TOKEN ?? "").trim();
  return {
    models: models.length ? models : [...DEFAULT_MODELS],
    liveModels: live.length ? live : [...DEFAULT_LIVE_MODELS],
    keyCount: signedIn ? 1 : 0,
    signedIn,
    email: (env.AIMAGIC_EMAIL ?? "").trim() || null,
  };
}
