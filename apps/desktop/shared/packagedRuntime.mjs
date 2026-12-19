// Only Electron sets the packaged marker; the dev and CLI entry points retain their environment workflow.
const providerEnv = /^(?:AIMAGIC_|GEMINI_|GOOGLE_|GOOGLEAI_|OPENAI_|ANTHROPIC_|COMPOSIO_|GMAIL_|GITHUB_|GH_|NOTION_|GROQ_|MISTRAL_|DEEPSEEK_|XAI_)/i;
const appOverride = /^COATCARD_(?:PACKAGED|MODELS|LIVE_MODELS|DECISION_MODEL|DESKTOP_DIR|RAG|ROUTING|HEDGE_MS|MAIL_PROVIDER)$|^COATCARD_EMBED_/i;
const nodeOverride = /^(?:NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i;
const storedModelOverrides = ["AIMAGIC_BASE_URL", "COATCARD_MODELS", "COATCARD_LIVE_MODELS", "COATCARD_DECISION_MODEL"];

export function sidecarRuntimeEnv(inherited, packaged) {
  const env = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (name.toUpperCase() === "COATCARD_PACKAGED") continue;
    if (packaged && (providerEnv.test(name) || appOverride.test(name) || nodeOverride.test(name))) continue;
    env[name] = value;
  }
  // Keep the built-in offline/package smoke hermetic; accepting its RAG-off setting does not enable providers.
  if (packaged && env.COATCARD_SMOKE === "1" && env.COATCARD_SMOKE_OFFLINE === "1") env.COATCARD_RAG = "off";
  env.COATCARD_PACKAGED = packaged ? "1" : "0";
  return env;
}

export function desktopDotenvPaths(env) {
  return env.COATCARD_PACKAGED === "1" || env.COATCARD_SMOKE_OFFLINE === "1" ? [] : [".env", "../../.env"];
}

export function managedAuthValues(values, packaged) {
  if (!packaged) return values;
  const result = { ...values };
  for (const name of storedModelOverrides) result[name] = null;
  return result;
}
