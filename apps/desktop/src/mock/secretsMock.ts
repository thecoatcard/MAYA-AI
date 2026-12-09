import { MAIL_DEFAULTS, maskSecret, validateDecisionModel, validateMail, validateModels, validateToken } from "../lib/settings/secretsForm.js";
import type { AiMagicStatus, ConnStatus, MailStatus, SecretService, SecretsApi, SecretsResult, SecretsStatus, TokenStatus } from "../lib/secrets.js";

/**
 * In-memory stand-in for the Electron secret store (mock transport only). Same contract as the real one: masked values only,
 * strict validation, partial updates merge. Values are kept in closure variables and never returned.
 */
export function createMockSecrets(onChange: () => void = () => {}) {
  const env = { aimagicToken: "eyJ.mock-aimagic-session-token.demo", aimagicEmail: "demo@aimagic.app", mail: { user: "demo@example.com" } };
  const app = {
    token: null as string | null, email: null as string | null, baseUrl: "https://aimagicbackend.onrender.com",
    models: [] as string[], liveModels: [] as string[], decisionModel: null as string | null,
    mail: null as null | { provider: "gmail" | "outlook" | "custom"; user: string; password: string; imapHost: string | null; imapPort: number | null; smtpHost: string | null; smtpPort: number | null },
    github: null as string | null, notion: null as string | null,
  };
  const stamp = () => Date.now();
  const when: Record<string, number | null> = { aimagic: null, mail: null, github: null, notion: null };

  const aimagic = (): AiMagicStatus => ({
    configured: !!app.token,
    email: app.email,
    baseUrl: app.baseUrl,
    masked: app.token ? maskSecret(app.token) : null,
    models: [...app.models],
    liveModels: [...app.liveModels],
    decisionModel: app.decisionModel,
    updatedAt: when.aimagic,
  });
  const mail = (): MailStatus => app.mail
    ? { configured: true, provider: app.mail.provider, user: app.mail.user, masked: maskSecret(app.mail.password), imapHost: app.mail.imapHost, imapPort: app.mail.imapPort, smtpHost: app.mail.smtpHost, smtpPort: app.mail.smtpPort, updatedAt: when.mail }
    : { configured: false, provider: "gmail", user: "", masked: "", imapHost: null, imapPort: null, smtpHost: null, smtpPort: null, updatedAt: null };
  const token = (v: string | null, k: string): TokenStatus => ({ configured: !!v, masked: v ? maskSecret(v) : "", updatedAt: when[k] });
  const status = (): SecretsStatus => ({ available: true, services: { aimagic: aimagic(), mail: mail(), github: token(app.github, "github"), notion: token(app.notion, "notion") } });
  const one = (s: SecretService) => (s === "aimagic" ? aimagic() : s === "mail" ? mail() : s === "github" ? token(app.github, "github") : token(app.notion, "notion"));
  const fail = (error: string): SecretsResult => ({ ok: false, error });

  const setImpl: SecretsApi["set"] = async ({ service, fields }) => {
    {
      const f = (fields ?? {}) as Record<string, any>;
      if (service === "aimagic") {
        if ("token" in f) app.token = f.token ? String(f.token).trim() : null;
        if ("email" in f) app.email = f.email ? String(f.email).trim() : null;
        if ("baseUrl" in f && f.baseUrl) app.baseUrl = String(f.baseUrl).trim();
        if ("models" in f) { const v = validateModels((f.models ?? []).join(" ")); if (!v.ok) return fail(v.error); app.models = v.fields.list ?? []; }
        if ("liveModels" in f) { const v = validateModels((f.liveModels ?? []).join(" "), "Live models"); if (!v.ok) return fail(v.error); app.liveModels = v.fields.list ?? []; }
        if ("decisionModel" in f) { const v = validateDecisionModel(String(f.decisionModel ?? "")); if (!v.ok) return fail(v.error); app.decisionModel = v.fields.value; }
        when.aimagic = stamp();
      } else if (service === "mail") {
        const cur = app.mail;
        const form = { provider: f.provider ?? cur?.provider ?? "gmail", user: f.user ?? cur?.user ?? "", appPassword: f.appPassword ?? "", imapHost: f.imapHost ?? cur?.imapHost ?? "", imapPort: String(f.imapPort ?? cur?.imapPort ?? ""), smtpHost: f.smtpHost ?? cur?.smtpHost ?? "", smtpPort: String(f.smtpPort ?? cur?.smtpPort ?? "") };
        const v = validateMail(form, !!cur);
        if (!v.ok) return fail(v.error);
        const d = form.provider === "custom" ? null : MAIL_DEFAULTS[form.provider as "gmail" | "outlook"];
        app.mail = {
          provider: form.provider, user: v.fields.user!, password: v.fields.appPassword ?? cur!.password,
          imapHost: form.provider === "gmail" ? null : d?.imapHost ?? v.fields.imapHost ?? null, imapPort: form.provider === "gmail" ? null : d?.imapPort ?? v.fields.imapPort ?? 993,
          smtpHost: form.provider === "gmail" ? null : d?.smtpHost ?? v.fields.smtpHost ?? null, smtpPort: form.provider === "gmail" ? null : d?.smtpPort ?? v.fields.smtpPort ?? 465,
        };
        when.mail = stamp();
      } else {
        const v = validateToken(String(f.token ?? ""));
        if (!v.ok) return fail(v.error);
        app[service] = v.fields.token; when[service] = stamp();
      }
      return { ok: true, status: one(service) };
    }
  };
  const clearImpl: SecretsApi["clear"] = async ({ service }) => {
    {
      if (service === "aimagic") { app.token = null; app.email = null; app.models = []; app.liveModels = []; app.decisionModel = null; }
      else if (service === "mail") app.mail = null;
      else app[service] = null;
      when[service] = null;
      return { ok: true, status: one(service) };
    }
  };
  const api: SecretsApi = {
    status: async () => status(),
    async set(req) { const r = await setImpl(req); if (r.ok) onChange(); return r; },
    async clear(req) { const r = await clearImpl(req); if (r.ok) onChange(); return r; },
  };

  /** What the mock sidecar's `connections.status` returns: app-stored values first, else the "env" baseline. */
  const connections = (): ConnStatus[] => {
    const activeToken = app.token ?? env.aimagicToken;
    const activeEmail = app.email ?? env.aimagicEmail;
    const a: ConnStatus = { id: "aimagic", name: "AiMagic", configured: !!activeToken, detail: activeToken ? `Signed in as ${activeEmail}` : "Not signed in", source: app.token ? "app" : "env", user: activeEmail, masked: maskSecret(activeToken) };
    const m: ConnStatus = app.mail
      ? { id: "gmail", name: "Mail", configured: true, detail: `${app.mail.user} configured`, source: "app", masked: maskSecret(app.mail.password), user: app.mail.user }
      : { id: "gmail", name: "Mail", configured: true, detail: `${env.mail.user} configured`, source: "env", user: env.mail.user };
    const t = (id: "github" | "notion", name: string, v: string | null): ConnStatus => (v ? { id, name, configured: true, detail: "token set", source: "app", masked: maskSecret(v) } : { id, name, configured: false, detail: `${id.toUpperCase()}_TOKEN not set` });
    return [a, m, t("github", "GitHub", app.github), t("notion", "Notion", app.notion)];
  };

  /** `connections.test {service}` (or legacy `{id}`): fixed, read-only style answers. */
  const test = (p: { service?: string; id?: string; index?: number }): { ok: boolean; message: string; detail?: string } => {
    const s = p.service ?? (p.id === "gmail" ? "mail" : p.id);
    const c = connections().find((x) => x.id === (s === "mail" ? "gmail" : s));
    if (!c || !c.configured) return { ok: false, message: "Not configured. Sign in or add it in Settings.", detail: "missing" };
    if (s === "aimagic") return { ok: true, message: "AiMagic connected (free plan, 48/50 remaining today).", detail: "GET /v1/quota ok" };
    if (s === "mail") return { ok: true, message: "Mailbox login works (nothing was read or sent).", detail: "IMAP login ok" };
    return { ok: true, message: "Token works.", detail: s === "github" ? "GET /user" : "GET /users/me" };
  };

  return { api, connections, test, snapshot: status };
}
export type MockSecrets = ReturnType<typeof createMockSecrets>;
