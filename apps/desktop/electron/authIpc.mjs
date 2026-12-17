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
  return { status: res.status, ok: res.ok, data, retryAt: res.status === 429 ? safeRetryAt(res.headers.get("Retry-After")) : undefined };
}

function safeRetryAt(value) {
  if (!value) return undefined;
  const now = Date.now();
  const trimmed = value.trim();
  const at = /^\d+$/.test(trimmed) ? now + Number(trimmed) * 1000 : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed) ? Date.parse(trimmed) : NaN;
  return Number.isFinite(at) && at > now && at - now <= 86_400_000 ? at : undefined;
}

const counter = z.number().int().nonnegative();
const quotaSchema = z.object({
  plan: z.string().trim().min(1),
  used_today: counter,
  limit: counter.nullable(),
  remaining: counter.nullable(),
  reset_in_seconds: counter.nullable(),
}).passthrough();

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
 *   packaged?: boolean,
 * }} o
 */
export function registerAuthIpc({ ipcMain, guard, store, apply, notifySession, packaged = false }) {
  let mutations = Promise.resolve();
  const serialize = (fn) => {
    const next = mutations.then(fn);
    mutations = next.catch(() => {});
    return next;
  };
  let clearedEnvironmentToken;
  let revision = 0;
  let sidecarSync = "ready";
  async function syncSidecar() {
    sidecarSync = "pending";
    try { await apply(); sidecarSync = "ready"; } catch { /* Retry only this local sync from status. */ }
    return sidecarSync;
  }
  const readAuthEnv = () => {
    const env = store.env();
    const fallback = packaged ? "" : (process.env.AIMAGIC_TOKEN || "").trim();
    const useFallback = !packaged && fallback !== clearedEnvironmentToken;
    return {
      revision,
      token: (env.AIMAGIC_TOKEN || (useFallback ? fallback : "")).trim(),
      email: (env.AIMAGIC_EMAIL || (useFallback ? process.env.AIMAGIC_EMAIL : "") || "").trim(),
      baseUrl: packaged ? DEFAULT_AIMAGIC_BASE_URL : env.AIMAGIC_BASE_URL || process.env.AIMAGIC_BASE_URL || DEFAULT_AIMAGIC_BASE_URL,
    };
  };

  const signedOut = (baseUrl, options = {}) => ({
    authenticated: false, verification: "signed-out", email: null, role: null, plan: null, baseUrl, quota: null, sidecarSync, ...options,
  });

  function isCurrent(start) {
    const now = readAuthEnv();
    return start.revision === now.revision && start.token === now.token &&
      start.baseUrl === now.baseUrl && start.email === now.email;
  }
  const changedSession = () => ({ ok: false, code: "STALE_SESSION", error: "The session changed. Refresh and try again." });

  function clearSession(start, expired, email = null) {
    return serialize(async () => {
      if (!isCurrent(start)) return null;
      await store.set("aimagic", expired ? { token: null } : { token: null, email: null });
      if (!packaged) clearedEnvironmentToken = (process.env.AIMAGIC_TOKEN || "").trim();
      revision++;
      const extra = expired ? { expired: true, email } : {};
      const sync = syncSidecar();
      notifySession?.(signedOut(start.baseUrl, extra));
      await sync;
      const state = signedOut(start.baseUrl, extra);
      if (sidecarSync === "ready") notifySession?.(state);
      return state;
    });
  }

  async function fetchSessionState(retryStale = true) {
    const start = readAuthEnv();
    const { token, email, baseUrl } = start;
    const refreshCurrent = () => {
      if (retryStale) return fetchSessionState(false);
      const current = readAuthEnv();
      return signedOut(current.baseUrl, current.token ? { verification: "unverified", email: current.email || null, offline: true } : {});
    };
    try { normalizeBaseUrl(baseUrl); } catch {
      return signedOut(DEFAULT_AIMAGIC_BASE_URL, { verification: token ? "unverified" : "signed-out", email: email || null, offline: true });
    }
    if (!token) {
      return signedOut(baseUrl);
    }
    try {
      const [meResult, quotaResult] = await Promise.allSettled([
        backendFetch(baseUrl, "/v1/users/me", { token }),
        backendFetch(baseUrl, "/v1/quota", { token }),
      ]);
      if (!isCurrent(start)) return refreshCurrent();
      const meRes = meResult.status === "fulfilled" ? meResult.value : null;
      const quotaRes = quotaResult.status === "fulfilled" ? quotaResult.value : null;
      if (meRes?.status === 401 || quotaRes?.status === 401) {
        const state = await clearSession(start, true, email || null);
        return state || refreshCurrent();
      }
      if (meRes?.status === 403 || quotaRes?.status === 403) return signedOut(baseUrl, { verification: "denied", email: email || null });
      const user = meRes?.ok ? meRes.data : null;
      const verifiedEmail = emailSchema.safeParse({ email: user?.email });
      if (!verifiedEmail.success) return signedOut(baseUrl, { verification: "unverified", email: email || null, offline: true });
      const parsedQuota = quotaSchema.safeParse(quotaRes?.ok ? quotaRes.data : null);
      const quota = parsedQuota.success ? parsedQuota.data : null;
      return {
        authenticated: true, verification: "verified", sidecarSync,
        email: verifiedEmail.data.email,
        role: user?.role || null,
        plan: quota?.plan || user?.plan || null,
        baseUrl,
        quota,
      };
    } catch {
      return isCurrent(start) ? signedOut(baseUrl, { verification: "unverified", email: email || null, offline: true }) : refreshCurrent();
    }
  }

  ipcMain.handle("auth_status", async (e) => {
    guard(e);
    if (sidecarSync === "pending") await serialize(() => sidecarSync === "pending" && syncSidecar());
    return fetchSessionState();
  });

  ipcMain.handle("auth_request_otp", async (e, req) => {
    guard(e);
    const parsed = emailSchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
    try {
      const baseUrl = normalizeBaseUrl(packaged ? DEFAULT_AIMAGIC_BASE_URL : parsed.data.baseUrl || readAuthEnv().baseUrl);
      if (store.status().available !== true) return { ok: false, error: "Secure storage is unavailable. Restore it before requesting a code.", code: "STORAGE_UNAVAILABLE" };
      const res = await backendFetch(baseUrl, "/auth/login", {
        method: "POST",
        body: { email: parsed.data.email },
      });
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not send verification code."), code: res.data?.code, ...(res.retryAt ? { retryAt: res.retryAt } : {}) };
      if (typeof res.data?.message !== "string" || !res.data.message.trim()) return { ok: false, error: "AiMagic did not confirm delivery. Check your inbox before requesting another code.", code: "OTP_DELIVERY_UNCONFIRMED" };
      return { ok: true, email: parsed.data.email, message: res.data.message };
    } catch (err) {
      return { ok: false, error: err instanceof AiMagicOriginError ? err.message : "Could not reach AiMagic backend. Check your internet connection." };
    }
  });

  ipcMain.handle("auth_verify_otp", async (e, req) => {
    guard(e);
    const parsed = verifySchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email and 6-digit code." };
    const start = readAuthEnv();
    try {
      const baseUrl = normalizeBaseUrl(packaged ? DEFAULT_AIMAGIC_BASE_URL : parsed.data.baseUrl || readAuthEnv().baseUrl);
      if (store.status().available !== true) return { ok: false, error: "Secure storage is unavailable. Restore it before verifying the code.", code: "STORAGE_UNAVAILABLE" };
      const body = { email: parsed.data.email, otp: parsed.data.otp };
      if (parsed.data.referralCode) body.referralCode = parsed.data.referralCode;
      const res = await backendFetch(baseUrl, "/auth/verify", { method: "POST", body });
      if (!res.ok || !res.data?.token) {
        return { ok: false, error: friendlyError(res.status, res.data, "Invalid or expired verification code."), code: res.data?.code };
      }
      const written = await serialize(async () => {
        if (!isCurrent(start)) return null;
        await store.set("aimagic", {
          token: res.data.token,
          email: parsed.data.email,
          baseUrl,
        });
        revision++;
        const written = readAuthEnv();
        await syncSidecar();
        return written;
      });
      if (!written || !isCurrent(written)) return changedSession();
      const session = await fetchSessionState();
      if (!session.expired && !isCurrent(written)) return changedSession();
      if (session.expired) return { ok: false, session, error: "Your session could not be verified. Please sign in again.", code: "UNAUTHORIZED" };
      if (!session.authenticated) {
        return { ok: false, session, error: session.verification === "denied" ? "AiMagic denied access for this account." : "Sign-in was saved but could not be verified. Retry the session check.", code: session.verification === "denied" ? "UNAUTHORIZED" : "SESSION_UNAVAILABLE" };
      }
      notifySession?.(session);
      const message = session.sidecarSync === "pending" ? "Account verified and saved. The local integration is unavailable; retry its connection." : res.data.message || "Signed in successfully.";
      return { ok: true, session, message };
    } catch (err) {
      return { ok: false, error: err instanceof AiMagicOriginError || err?.name === "SecretError" ? err.message : "Could not complete sign-in. Try again." };
    }
  });

  ipcMain.handle("auth_logout", async (e) => {
    guard(e);
    const start = readAuthEnv();
    const { token, baseUrl } = start;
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
      const session = await clearSession(start, false);
      if (!session) return { ok: false, error: "The session changed during sign-out. Try again if you still want to sign out." };
      if (session.sidecarSync === "pending") warning = [warning, "Signed out on this device; local integration sync is pending."].filter(Boolean).join(" ");
      return { ok: true, session, ...(warning ? { warning } : {}) };
    } catch {
      return { ok: false, error: "Could not finish signing out on this device. Try again." };
    }
  });

  ipcMain.handle("auth_quota", async (e) => {
    guard(e);
    const start = readAuthEnv();
    const { token, baseUrl } = start;
    if (!token) return { ok: false, error: "Not signed in.", code: "UNAUTHORIZED" };
    try {
      const res = await backendFetch(baseUrl, "/v1/quota", { token });
      if (!isCurrent(start)) return changedSession();
      if (res.status === 401) {
        const session = await clearSession(start, true);
        if (!session) return { ok: false, error: "The session changed while loading quota. Refresh to try again.", code: "STALE_SESSION" };
        return { ok: false, error: "Your session has expired. Please sign in again.", code: "UNAUTHORIZED" };
      }
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not load quota.") };
      const parsedQuota = quotaSchema.safeParse(res.data);
      if (!parsedQuota.success) return { ok: false, error: "AiMagic returned unusable quota data. Try refreshing again.", code: "QUOTA_UNAVAILABLE" };
      return { ok: true, quota: parsedQuota.data };
    } catch {
      return isCurrent(start) ? { ok: false, error: "Could not reach AiMagic backend." } : changedSession();
    }
  });
}
