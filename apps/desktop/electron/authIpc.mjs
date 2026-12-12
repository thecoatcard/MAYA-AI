// Electron main-process Auth IPC for AiMagic Backend (OTP login, logout, session & quota tracking).
// Tokens are encrypted via safeStorage (secretStore) and never returned to the renderer.
import { z } from "zod";

export const DEFAULT_AIMAGIC_BASE_URL = "https://aimagicbackend.onrender.com";

const normalizeBaseUrl = (url) => ((url ?? "").trim() || DEFAULT_AIMAGIC_BASE_URL).replace(/\/+$/, "");
const backendOrigin = z.string().trim().url().max(300).refine(value => {
  try {
    const u = new URL(value);
    return !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)));
  } catch { return false; }
});

const emailSchema = z.object({
  email: z.string().trim().email().max(254),
  baseUrl: backendOrigin.optional(),
}).strict();

const verifySchema = z.object({
  email: z.string().trim().email().max(254),
  otp: z.string().trim().regex(/^[0-9]{6}$/),
  referralCode: z.string().trim().max(64).optional(),
  baseUrl: backendOrigin.optional(),
}).strict();

async function backendFetch(baseUrl, path, { method = "GET", token, body, timeoutMs = 15_000 } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}${path}`, {
    method,
    redirect: "error",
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

const invalidSession = (res) => res?.status === 401 || (res?.status === 403 && res.data?.code === "ACCOUNT_BLOCKED");

/**
 * @param {{
 *   ipcMain: { handle(ch: string, fn: (e: any, ...a: any[]) => any): void },
 *   guard: (e: any) => void,
 *   store: ReturnType<typeof import("./secretStore.mjs").createSecretStore>,
 *   apply: (signedOut: boolean) => Promise<void>,
 *   notifySession?: (session: any) => void,
 * }} o
 */
export function registerAuthIpc({ ipcMain, guard, store, apply, notifySession }) {
  let signedOut = false;
  let revision = 0;
  let pendingStatus;
  const changed = { ok: false, error: "The signed-in account has changed." };
  const readAuthEnv = () => {
    const env = store.env();
    return {
      token: signedOut ? "" : (env.AIMAGIC_TOKEN || process.env.AIMAGIC_TOKEN || "").trim(),
      email: signedOut ? "" : (env.AIMAGIC_EMAIL || process.env.AIMAGIC_EMAIL || "").trim(),
      baseUrl: normalizeBaseUrl(env.AIMAGIC_BASE_URL || process.env.AIMAGIC_BASE_URL),
    };
  };

  // Serialize only credential changes. A slow remote probe must not hold the lock.
  let changes = Promise.resolve();
  function change(fn) {
    const next = changes.then(fn);
    changes = next.catch(() => {});
    return next;
  }

  async function clearSession(token, expired, warning) {
    return change(async () => {
      const current = readAuthEnv();
      if (current.token !== token) return changed;
      if (store.env().AIMAGIC_TOKEN) {
        try { await store.set("aimagic", { token: null, email: null }); }
        catch {
          if (!expired) return { ok: false, error: "Could not clear the saved login. Unlock secure storage and try again." };
          warning = "Session expired. The saved login could not be cleared.";
        }
      }
      signedOut = true;
      try { await apply(true); }
      catch { warning = "Signed out locally. Restart Maya before continuing."; }
      const session = { authenticated: false, email: null, role: null, plan: null, baseUrl: current.baseUrl, quota: null,
        ...(expired && { expired }), ...(warning && { warning }) };
      notifySession?.(session);
      return { ok: true, session, ...(warning && { warning }) };
    });
  }

  function fetchSessionState() {
    const current = readAuthEnv();
    if (pendingStatus?.token === current.token && pendingStatus.baseUrl === current.baseUrl) return pendingStatus.promise;
    const promise = probe(current).finally(() => {
      if (pendingStatus?.promise === promise) pendingStatus = undefined;
    });
    pendingStatus = { token: current.token, baseUrl: current.baseUrl, promise };
    return promise;
  }

  async function probe({ token, email, baseUrl }) {
    if (!token) {
      return { authenticated: false, email: email || null, role: null, plan: null, baseUrl, quota: null };
    }
    try {
      const [meRes, quotaRes] = await Promise.all([
        backendFetch(baseUrl, "/v1/users/me", { token }),
        backendFetch(baseUrl, "/v1/quota", { token }),
      ].map(request => request.catch(() => null)));
      // An older request must never clear a replacement session. A failed quota
      // probe also must not hide an explicit rejection from the profile probe.
      const current = readAuthEnv();
      if (current.token !== token || current.baseUrl !== baseUrl) return fetchSessionState();
      if (invalidSession(meRes) || invalidSession(quotaRes)) {
        const cleared = await clearSession(token, true);
        return cleared.session ?? fetchSessionState();
      }
      const user = meRes?.ok ? meRes.data : null;
      const quota = quotaRes?.ok ? quotaRes.data : null;
      if (!user && !quota) throw new Error("Session check unavailable");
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
    const baseUrl = normalizeBaseUrl(parsed.data.baseUrl || readAuthEnv().baseUrl);
    try {
      const res = await backendFetch(baseUrl, "/auth/login", {
        method: "POST",
        body: { email: parsed.data.email, client: "coatcard" },
      });
      if (!res.ok) return { ok: false, error: friendlyError(res.status, res.data, "Could not send verification code."), code: res.data?.code };
      return { ok: true, email: parsed.data.email, message: res.data?.message || "Code sent to your email." };
    } catch {
      return { ok: false, error: "Could not reach AiMagic backend. Check your internet connection." };
    }
  });

  ipcMain.handle("auth_verify_otp", async (e, req) => {
    guard(e);
    const parsed = verifySchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email and 6-digit code." };
    const attempt = ++revision;
    const baseUrl = normalizeBaseUrl(parsed.data.baseUrl || readAuthEnv().baseUrl);
    try {
      const body = { email: parsed.data.email, otp: parsed.data.otp, client: "coatcard" };
      if (parsed.data.referralCode) body.referralCode = parsed.data.referralCode;
      const res = await backendFetch(baseUrl, "/auth/verify", { method: "POST", body });
      if (!res.ok || typeof res.data?.token !== "string" || !res.data.token.trim()) {
        return { ok: false, error: friendlyError(res.status, res.data, "Invalid or expired verification code."), code: res.data?.code };
      }
      await change(async () => {
        if (attempt !== revision) return;
        const previous = store.env();
        const rollback = { token: previous.AIMAGIC_TOKEN ?? null, email: previous.AIMAGIC_EMAIL ?? null, baseUrl: previous.AIMAGIC_BASE_URL ?? null };
        await store.set("aimagic", { token: res.data.token, email: parsed.data.email, baseUrl });
        try { await apply(false); }
        catch {
          await store.set("aimagic", rollback);
          await apply(signedOut);
          throw new Error("Session synchronization failed");
        }
        signedOut = false;
      });
      if (attempt !== revision) return changed;
      const session = await fetchSessionState();
      if (attempt !== revision) return changed;
      if (!session.authenticated) return { ok: false, error: "AiMagic rejected this session. Sign in again." };
      notifySession?.(session);
      return { ok: true, session, message: res.data.message || "Signed in successfully." };
    } catch (err) {
      return { ok: false, error: err?.name === "SecretError" ? err.message : "Could not complete sign-in. Try again." };
    }
  });

  ipcMain.handle("auth_logout", async (e) => {
    guard(e);
    const attempt = ++revision;
    await changes;
    if (attempt !== revision) return changed;
    const { token, baseUrl } = readAuthEnv();
    let warning;
    if (token) {
      try {
        const res = await backendFetch(baseUrl, "/auth/logout", { method: "POST", token, timeoutMs: 8000 });
        if (!res.ok && res.status !== 401) warning = "Signed out locally. Server sign-out was not confirmed.";
      } catch {
        warning = "Signed out locally; server session could not be reached.";
      }
    }
    if (attempt !== revision) return changed;
    return clearSession(token, false, warning);
  });

  ipcMain.handle("auth_quota", async (e) => {
    guard(e);
    const { token, baseUrl } = readAuthEnv();
    if (!token) return { ok: false, error: "Not signed in.", code: "UNAUTHORIZED" };
    try {
      const res = await backendFetch(baseUrl, "/v1/quota", { token });
      if (readAuthEnv().token !== token) return { ok: false, error: "The signed-in account has changed." };
      if (invalidSession(res)) {
        await clearSession(token, true);
        return { ok: false, error: "Your session has expired. Please sign in again.", code: "UNAUTHORIZED" };
      }
      if (!res.ok || !Number.isFinite(res.data?.used_today)) return { ok: false, error: friendlyError(res.status, res.data, "Could not load quota.") };
      return { ok: true, quota: res.data };
    } catch {
      return { ok: false, error: "Could not reach AiMagic backend." };
    }
  });
}
