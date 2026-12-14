// Electron main-process Auth IPC for AiMagic Backend (OTP login, logout, session & quota tracking).
// Tokens are encrypted via safeStorage (secretStore) and never returned to the renderer.
import { z } from "zod";

import { AiMagicOriginError, DEFAULT_AIMAGIC_BASE_URL, gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";
export { DEFAULT_AIMAGIC_BASE_URL };

const emailSchema = z.object({
  email: z.string().trim().email().max(254),
  baseUrl: z.string().trim().url().max(300).optional(),
}).strict();

const verifySchema = z.object({
  email: z.string().trim().email().max(254),
  otp: z.string().trim().regex(/^[0-9]{6}$/),
  referralCode: z.string().trim().max(64).optional(),
  baseUrl: z.string().trim().url().max(300).optional(),
}).strict();

async function backendFetch(baseUrl, path, { method = "GET", token, body, timeoutMs = 15_000 } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await gatewayFetch(baseUrl, path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, ok: res.ok, data };
}

function friendlyError(status, data, fallback) {
  if (typeof data?.error === "string" && data.error.trim()) return data.error.trim();
  if (status === 401) return "Your session has expired. Please sign in again.";
  if (status === 403) return "This email address is not authorised to access AiMagic.";
  if (status === 429) return "Too many requests. Please wait a moment and try again.";
  if (status === 503) return "Sign-in is temporarily unavailable. Please try again later.";
  return fallback;
}

/**
 * @param {{
 *   ipcMain: { handle(ch: string, fn: (e: any, ...a: any[]) => any): void },
 *   guard: (e: any) => void,
 *   store: ReturnType<typeof import("./secretStore.mjs").createSecretStore>,
 *   apply: () => Promise<void>,
 *   notifySession?: (session: any) => void,
 * }} o
 */
export function registerAuthIpc({ ipcMain, guard, store, apply, notifySession }) {
  const readAuthEnv = () => {
    const env = store.env();
    return {
      token: (env.AIMAGIC_TOKEN || process.env.AIMAGIC_TOKEN || "").trim(),
      email: (env.AIMAGIC_EMAIL || process.env.AIMAGIC_EMAIL || "").trim(),
      baseUrl: env.AIMAGIC_BASE_URL || process.env.AIMAGIC_BASE_URL || DEFAULT_AIMAGIC_BASE_URL,
    };
  };

  async function fetchSessionState() {
    const { token, email, baseUrl } = readAuthEnv();
    try { normalizeBaseUrl(baseUrl); } catch {
      return { authenticated: false, email: email || null, role: null, plan: null, baseUrl: DEFAULT_AIMAGIC_BASE_URL, quota: null, offline: true };
    }
    if (!token) {
      return { authenticated: false, email: email || null, role: null, plan: null, baseUrl, quota: null };
    }
    try {
      const [meRes, quotaRes] = await Promise.all([
        backendFetch(baseUrl, "/v1/users/me", { token }),
        backendFetch(baseUrl, "/v1/quota", { token }),
      ]);
      if (meRes.status === 401 || quotaRes.status === 401) {
        await store.set("aimagic", { token: null }).catch(() => {});
        await apply().catch(() => {});
        const state = {
          authenticated: false,
          email: email || null,
          role: null,
          plan: null,
          baseUrl,
          quota: null,
          expired: true,
        };
        notifySession?.(state);
        return state;
      }
      const user = meRes.ok ? meRes.data : null;
      const quota = quotaRes.ok ? quotaRes.data : null;
      return {
        authenticated: true,
        email: user?.email || email || null,
        role: user?.role || null,
        plan: quota?.plan || user?.plan || "free",
        baseUrl,
        quota,
      };
    } catch {
      return {
        authenticated: true,
        email: email || null,
        role: null,
        plan: null,
        baseUrl,
        quota: null,
        offline: true,
      };
    }
  }

  ipcMain.handle("auth_status", async (e) => {
    guard(e);
    return fetchSessionState();
  });

  ipcMain.handle("auth_request_otp", async (e, req) => {
    guard(e);
    const parsed = emailSchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
    try {
      const baseUrl = normalizeBaseUrl(parsed.data.baseUrl || readAuthEnv().baseUrl);
      const res = await backendFetch(baseUrl, "/auth/login", {
        method: "POST",
        body: { email: parsed.data.email },
      });
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not send verification code."), code: res.data?.code };
      return { ok: true, email: parsed.data.email, message: res.data?.message || "Code sent to your email." };
    } catch (err) {
      return { ok: false, error: err instanceof AiMagicOriginError ? err.message : "Could not reach AiMagic backend. Check your internet connection." };
    }
  });

  ipcMain.handle("auth_verify_otp", async (e, req) => {
    guard(e);
    const parsed = verifySchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email and 6-digit code." };
    try {
      const baseUrl = normalizeBaseUrl(parsed.data.baseUrl || readAuthEnv().baseUrl);
      const body = { email: parsed.data.email, otp: parsed.data.otp };
      if (parsed.data.referralCode) body.referralCode = parsed.data.referralCode;
      const res = await backendFetch(baseUrl, "/auth/verify", { method: "POST", body });
      if (!res.ok || !res.data?.token) {
        return { ok: false, error: friendlyError(res.status, res.data, "Invalid or expired verification code."), code: res.data?.code };
      }
      await store.set("aimagic", {
        token: res.data.token,
        email: parsed.data.email,
        baseUrl,
      });
      await apply().catch(() => {});
      const session = await fetchSessionState();
      notifySession?.(session);
      return { ok: true, session, message: res.data.message || "Signed in successfully." };
    } catch (err) {
      return { ok: false, error: err instanceof AiMagicOriginError || err?.name === "SecretError" ? err.message : "Could not complete sign-in. Try again." };
    }
  });

  ipcMain.handle("auth_logout", async (e) => {
    guard(e);
    const { token, baseUrl } = readAuthEnv();
    let warning;
    if (token) {
      try {
        await backendFetch(baseUrl, "/auth/logout", { method: "POST", token, timeoutMs: 8000 });
      } catch {
        warning = "Signed out locally; server session could not be reached.";
      }
    }
    await store.set("aimagic", { token: null, email: null }).catch(() => {});
    await apply().catch(() => {});
    const session = { authenticated: false, email: null, role: null, plan: null, baseUrl, quota: null };
    notifySession?.(session);
    return { ok: true, session, ...(warning ? { warning } : {}) };
  });

  ipcMain.handle("auth_quota", async (e) => {
    guard(e);
    const { token, baseUrl } = readAuthEnv();
    if (!token) return { ok: false, error: "Not signed in.", code: "UNAUTHORIZED" };
    try {
      const res = await backendFetch(baseUrl, "/v1/quota", { token });
      if (res.status === 401) {
        await store.set("aimagic", { token: null }).catch(() => {});
        await apply().catch(() => {});
        const session = { authenticated: false, email: null, role: null, plan: null, baseUrl, quota: null, expired: true };
        notifySession?.(session);
        return { ok: false, error: "Your session has expired. Please sign in again.", code: "UNAUTHORIZED" };
      }
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not load quota.") };
      return { ok: true, quota: res.data };
    } catch {
      return { ok: false, error: "Could not reach AiMagic backend." };
    }
  });
}
