import { maskSecret, validateDecisionModel, validateModels } from "../lib/settings/secretsForm.js";
import type { AiMagicStatus, ConnStatus, SecretsApi, SecretsStatus } from "../lib/secrets.js";

/** In-memory AiMagic-only stand-in for the Electron settings bridge. */
export function createMockSecrets(onChange: () => void = () => {}) {
  const env = { token: "fixture-aimagic-session-token", email: "demo@example.test" };
  const initial = (): AiMagicStatus => ({
    configured: false, email: null, baseUrl: "https://aimagicbackend.onrender.com",
    masked: null, models: [], liveModels: [], decisionModel: null, updatedAt: null,
  });
  let app = initial();
  let token: string | null = null;
  const aimagic = (): AiMagicStatus => ({ ...app, models: [...app.models], liveModels: [...app.liveModels] });
  const status = (): SecretsStatus => ({ available: true, services: { aimagic: aimagic() } });
  const fail = () => ({ ok: false as const, error: "Invalid AiMagic settings." });

  const api: SecretsApi = {
    status: async () => status(),
    async set({ service, fields }) {
      if (service !== "aimagic" || Object.keys(fields).some(f => !["token", "email", "baseUrl", "models", "liveModels", "decisionModel"].includes(f))) return fail();
      const f = fields as Record<string, unknown>;
      if ("token" in f && f.token !== null && (typeof f.token !== "string" || f.token.trim().length < 10 || f.token.trim().length > 4000)) return fail();
      if ("email" in f && f.email !== null && (typeof f.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim()))) return fail();
      if ("baseUrl" in f && f.baseUrl !== null) {
        if (typeof f.baseUrl !== "string") return fail();
        try { new URL(f.baseUrl); } catch { return fail(); }
      }
      const readModels = (value: unknown) => value == null ? validateModels("") : Array.isArray(value) && value.every(x => typeof x === "string") ? validateModels(value.join(" ")) : null;
      const models = "models" in f ? readModels(f.models) : validateModels(app.models.join(" "));
      const live = "liveModels" in f ? readModels(f.liveModels) : validateModels(app.liveModels.join(" "));
      const decision = "decisionModel" in f ? (f.decisionModel === null || typeof f.decisionModel === "string" ? validateDecisionModel(f.decisionModel ?? "") : null) : validateDecisionModel(app.decisionModel ?? "");
      if (!models?.ok || !live?.ok || !decision?.ok) return fail();
      token = "token" in f ? typeof f.token === "string" ? f.token.trim() : null : token;
      app = {
        configured: !!token, masked: token ? maskSecret(token) : null,
        email: "email" in f ? typeof f.email === "string" ? f.email.trim() : null : app.email,
        baseUrl: "baseUrl" in f ? typeof f.baseUrl === "string" ? f.baseUrl.trim() : initial().baseUrl : app.baseUrl,
        models: models.fields.list ?? [], liveModels: live.fields.list ?? [], decisionModel: decision.fields.value, updatedAt: Date.now(),
      };
      onChange();
      return { ok: true, status: aimagic() };
    },
    async clear({ service }) {
      if (service !== "aimagic") return fail();
      token = null;
      app = initial();
      onChange();
      return { ok: true, status: aimagic() };
    },
  };

  const connections = (): ConnStatus[] => {
    const activeToken = token ?? env.token;
    const activeEmail = app.email ?? env.email;
    return [{ id: "aimagic", name: "AiMagic", configured: true, detail: `Signed in as ${activeEmail}`, source: token ? "app" : "env", user: activeEmail, masked: maskSecret(activeToken) }];
  };

  const test = (p: { service?: string; id?: string }): { ok: boolean; message: string; detail?: string } =>
    (p.service ?? p.id) === "aimagic"
      ? { ok: true, message: "AiMagic connected (free plan, 48/50 remaining today).", detail: "GET /v1/quota ok" }
      : { ok: false, message: "This connection is only managed through the Plugin Marketplace." };

  return { api, connections, test, snapshot: status };
}
export type MockSecrets = ReturnType<typeof createMockSecrets>;
