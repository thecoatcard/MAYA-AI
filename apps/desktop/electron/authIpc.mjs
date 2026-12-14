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
  let mutations = Promise.resolve();
  const serialize = (fn) => {
    const next = mutations.then(fn);
    mutations = next.catch(() => {});
    return next;
  };
  let clearedEnvironmentToken;
  const readAuthEnv = () => {
    const env = store.env();
    const fallback = (process.env.AIMAGIC_TOKEN || "").trim();
    const useFallback = fallback !== clearedEnvironmentToken;
    return {
      token: (env.AIMAGIC_TOKEN || (useFallback ? fallback : "")).trim(),
      email: (env.AIMAGIC_EMAIL || (useFallback ? process.env.AIMAGIC_EMAIL : "") || "").trim(),
      baseUrl: env.AIMAGIC_BASE_URL || process.env.AIMAGIC_BASE_URL || DEFAULT_AIMAGIC_BASE_URL,
    };
  };

  const signedOut = (baseUrl, options = {}) => ({
    authenticated: false, email: null, role: null, plan: null, baseUrl, quota: null, ...options,
  });

  function clearSession({ token, baseUrl }, expired, email = null) {
    return serialize(async () => {
      const current = readAuthEnv();
      if (current.token !== token || current.baseUrl !== baseUrl) return null;
      await store.set("aimagic", expired ? { token: null } : { token: null, email: null });
      clearedEnvironmentToken = (process.env.AIMAGIC_TOKEN || "").trim();
      await apply();
      const state = signedOut(baseUrl, expired ? { expired: true, email } : {});
      notifySession?.(state);
      return state;
    });
  }

  async function fetchSessionState(retryStale = true) {
    const { token, email, baseUrl } = readAuthEnv();
    try { normalizeBaseUrl(baseUrl); } catch {
      return { authenticated: false, email: email || null, role: null, plan: null, baseUrl: DEFAULT_AIMAGIC_BASE_URL, quota: null, offline: true };
    }
    if (!token) {
      return { authenticated: false, email: email || null, role: null, plan: null, baseUrl, quota: null };
    }
    try {
      const [meResult, quotaResult] = await Promise.allSettled([
        backendFetch(baseUrl, "/v1/users/me", { token }),
        backendFetch(baseUrl, "/v1/quota", { token }),
      ]);
      const meRes = meResult.status === "fulfilled" ? meResult.value : null;
      const quotaRes = quotaResult.status === "fulfilled" ? quotaResult.value : null;
      if (meRes?.status === 401 || quotaRes?.status === 401) {
        const state = await clearSession({ token, baseUrl }, true, email || null);
        if (state) return state;
        if (retryStale) return fetchSessionState(false);
        const current = readAuthEnv();
        return { ...signedOut(current.baseUrl), authenticated: !!current.token, email: current.email || null, offline: true };
      }
      if (!meRes || !quotaRes) throw new Error("AiMagic session check incomplete.");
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
      await serialize(async () => {
        await store.set("aimagic", {
          token: res.data.token,
          email: parsed.data.email,
          baseUrl,
        });
        await apply();
      });
      const session = await fetchSessionState();
      if (!session.authenticated) {
        return { ok: false, error: "Your session could not be verified. Please sign in again.", code: "UNAUTHORIZED" };
      }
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
        const res = await backendFetch(baseUrl, "/auth/logout", { method: "POST", token, timeoutMs: 8000 });
        if (!res.ok && res.status !== 401) warning = "Signed out locally; server sign-out could not be confirmed.";
      } catch {
        warning = "Signed out locally; server session could not be reached.";
      }
    }
    try {
      const session = await clearSession({ token, baseUrl }, false);
      if (!session) return { ok: false, error: "The session changed during sign-out. Try again if you still want to sign out." };
      return { ok: true, session, ...(warning ? { warning } : {}) };
    } catch {
      return { ok: false, error: "Could not finish signing out on this device. Try again." };
    }
  });

  ipcMain.handle("auth_quota", async (e) => {
    guard(e);
    const { token, baseUrl } = readAuthEnv();
    if (!token) return { ok: false, error: "Not signed in.", code: "UNAUTHORIZED" };
    try {
      const res = await backendFetch(baseUrl, "/v1/quota", { token });
      if (res.status === 401) {
        const session = await clearSession({ token, baseUrl }, true);
        if (!session) return { ok: false, error: "The session changed while loading quota. Refresh to try again.", code: "STALE_SESSION" };
        return { ok: false, error: "Your session has expired. Please sign in again.", code: "UNAUTHORIZED" };
      }
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not load quota.") };
      return { ok: true, quota: res.data };
    } catch {
      return { ok: false, error: "Could not reach AiMagic backend." };
    }
  });
}
