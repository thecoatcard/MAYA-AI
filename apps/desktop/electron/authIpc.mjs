// Electron main-process Auth IPC for AiMagic Backend (OTP login, logout, session & quota tracking).
// Tokens are encrypted via safeStorage (secretStore) and never returned to the renderer.
import { z } from "zod";
import { randomUUID } from "node:crypto";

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

const CAPABILITY_PATH = "/auth/capabilities";
const COATCARD_CLIENT = "coatcard";
function otpProtocol({ status, ok, data }) {
  if (ok && data?.otp?.coatcardScoped === true) return "coatcard";
  // Compatibility is limited to the known legacy router response, never a proxy error, malformed response, or timeout.
  if (status === 404 && data?.statusCode === 404 && data.error === "Not Found" &&
      data.message === "Route GET:/auth/capabilities not found") return "legacy";
  return null;
}

function matchingOtpReceipt(data, protocol) {
  return protocol === "coatcard" ? data?.session_client === COATCARD_CLIENT : !Object.hasOwn(data ?? {}, "session_client");
}

const otpUnavailable = () => ({ ok: false, code: "OTP_PROTOCOL_UNAVAILABLE", error: "Could not confirm AiMagic sign-in compatibility. Check your connection and try again." });
const otpRequired = () => ({ ok: false, code: "OTP_REQUEST_REQUIRED", error: "Request a new verification code for this email before trying again." });
const otpBusy = () => ({ ok: false, code: "OTP_IN_PROGRESS", error: "A sign-in request is already in progress." });

const counter = z.number().int().nonnegative();
const quotaSchema = z.object({
  plan: z.string().trim().min(1),
  used_today: counter,
  limit: counter.nullable(),
  remaining: counter.nullable(),
  reset_in_seconds: counter.nullable(),
  usage_measured: z.boolean().optional(),
});

function friendlyError(status, data, fallback) {
  if (typeof data?.error === "string" && data.error.trim()) return data.error.trim();
  if (status === 401) return fallback;
  if (status === 403) return "This email address is not authorised to access AiMagic.";
  if (status === 429) return "Too many requests. Please wait a moment and try again.";
  if (status === 503) return "Sign-in is temporarily unavailable. Please try again later.";
  return fallback;
}

function profileFailure(reply) {
  if (reply.status === 401 && reply.data?.code === "UNAUTHORIZED") {
    switch (reply.data.error) {
      case "token_expired": return "expired";
      case "session_superseded": return "superseded";
      case "invalid_token": return "invalid";
      case "account_unavailable": return "account-unavailable";
    }
  }
  if (reply.status === 403) return "account-unavailable";
  return null;
}

function sessionProblem(reason) {
  if (reason === "expired") return "Your AiMagic session expired. Sign in again.";
  if (reason === "superseded") return "A newer AiMagic sign-in replaced this session. Sign in again to use this device.";
  if (reason === "invalid") return "The saved AiMagic sign-in is no longer valid. Sign in again.";
  return "AiMagic did not allow access for this account. Check your account access before trying again.";
}

/**
 * @param {{
 *   ipcMain: { handle(ch: string, fn: (e: any, ...a: any[]) => any): void },
 *   guard: (e: any) => void,
 *   store: ReturnType<typeof import("./secretStore.mjs").createSecretStore>,
 *   apply: () => Promise<void>,
 *   notifySession?: (session: any) => void,
 *   notifyRemoteLogout?: (status: "unconfirmed") => void,
 *   packaged?: boolean,
 * }} o
 */
export function registerAuthIpc({ ipcMain, guard, store, apply, notifySession, notifyRemoteLogout, packaged = false }) {
  let mutations = Promise.resolve();
  const serialize = (fn) => {
    const next = mutations.then(fn);
    mutations = next.catch(() => {});
    return next;
  };
  let clearedEnvironmentToken;
  let revision = 0;
  let issuedOtp = null;
  let otpInFlight = false;
  let sidecarSync = "ready";
  let verifiedQuota = null;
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

  function clearSession(start, reason = null, email = null) {
    return serialize(async () => {
      if (!isCurrent(start)) return null;
      await store.set("aimagic", reason ? { token: null } : { token: null, email: null });
      if (!packaged) clearedEnvironmentToken = (process.env.AIMAGIC_TOKEN || "").trim();
      revision++;
      issuedOtp = null;
      verifiedQuota = null;
      const extra = reason ? { sessionReason: reason, ...(reason === "expired" ? { expired: true } : {}), email } : {};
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
      const profile = await backendFetch(baseUrl, "/v1/users/me", { token });
      if (!isCurrent(start)) return refreshCurrent();
      const reason = profileFailure(profile);
      if (reason) {
        verifiedQuota = null;
        if (reason === "account-unavailable") return signedOut(baseUrl, { verification: "denied", sessionReason: reason, email: email || null });
        const state = await clearSession(start, reason, email || null);
        return state || refreshCurrent();
      }
      const user = profile.ok ? profile.data : null;
      const verifiedEmail = emailSchema.safeParse({ email: user?.email });
      if (!verifiedEmail.success) {
        verifiedQuota = null;
        return signedOut(baseUrl, { verification: "unverified", email: email || null, offline: true });
      }
      if (!verifiedQuota || !isCurrent(verifiedQuota.start) || verifiedQuota.email !== verifiedEmail.data.email) {
        verifiedQuota = { start, email: verifiedEmail.data.email, key: randomUUID() };
      }
      return {
        authenticated: true, verification: "verified", sidecarSync,
        email: verifiedEmail.data.email,
        role: user?.role || null,
        plan: user?.plan || null,
        baseUrl,
        quota: null,
        quotaScope: verifiedQuota.key,
      };
    } catch {
      if (!isCurrent(start)) return refreshCurrent();
      verifiedQuota = null;
      return signedOut(baseUrl, { verification: "unverified", email: email || null, offline: true });
    }
  }

  ipcMain.handle("auth_check_backend_compatibility", async (e) => {
    guard(e);
    // User-invoked About read only: never attach the saved bearer or account details.
    try {
      const start = readAuthEnv();
      const reply = await backendFetch(normalizeBaseUrl(start.baseUrl), CAPABILITY_PATH, { timeoutMs: 5000 });
      if (!isCurrent(start) || !reply.ok) return { state: "not-reported" };
      const contract = reply.data?.desktop;
      const version = contract?.contractVersion;
      if (!Number.isSafeInteger(version) || version < 1 || version > 65535) return { state: "not-reported" };
      if (version !== 1) return { state: "incompatible", version };
      return typeof contract.nativeLiveEnrollment === "boolean"
        ? { state: "recognized", version, nativeLiveEnrollment: contract.nativeLiveEnrollment }
        : { state: "not-reported" };
    } catch { return { state: "not-reported" }; }
  });

  ipcMain.handle("auth_status", async (e) => {
    guard(e);
    if (sidecarSync === "pending") await serialize(() => sidecarSync === "pending" && syncSidecar());
    return fetchSessionState();
  });

  ipcMain.handle("auth_request_otp", async (e, req) => {
    guard(e);
    const parsed = emailSchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
    if (otpInFlight) return otpBusy();
    const start = readAuthEnv();
    otpInFlight = true;
    let sent = false;
    try {
      const baseUrl = normalizeBaseUrl(packaged ? DEFAULT_AIMAGIC_BASE_URL : parsed.data.baseUrl || start.baseUrl);
      const storage = store.checkOtpWrite();
      if (!storage.ok) return storage;
      const capabilities = await backendFetch(baseUrl, CAPABILITY_PATH, { timeoutMs: 5000 });
      if (!isCurrent(start)) return changedSession();
      const protocol = otpProtocol(capabilities);
      if (!protocol) return otpUnavailable();
      const recheck = store.checkOtpWrite();
      if (!recheck.ok) return recheck;
      const email = parsed.data.email;
      const prior = issuedOtp;
      issuedOtp = null;
      sent = true;
      const res = await backendFetch(baseUrl, "/auth/login", {
        method: "POST",
        body: { email, ...(protocol === "coatcard" ? { client: COATCARD_CLIENT } : {}) },
      });
      if (!isCurrent(start)) return changedSession();
      if (!res.ok) {
        if (res.status === 429 && prior?.email.toLowerCase() === email.toLowerCase() &&
            prior.baseUrl === baseUrl && prior.protocol === protocol && prior.revision === start.revision &&
            prior.account === start.email) issuedOtp = prior;
        return { ok: false, error: friendlyError(res.status, res.data, "Could not send verification code."), code: res.data?.code, ...(res.retryAt ? { retryAt: res.retryAt } : {}) };
      }
      if (typeof res.data?.message !== "string" || !res.data.message.trim() || !matchingOtpReceipt(res.data, protocol)) {
        return { ok: false, error: "AiMagic did not confirm delivery in the expected sign-in session. Check your inbox before requesting another code.", code: "OTP_DELIVERY_UNCONFIRMED" };
      }
      issuedOtp = { email, baseUrl, protocol, revision: start.revision, account: start.email };
      return { ok: true, email, message: res.data.message };
    } catch (err) {
      if (sent) return { ok: false, code: "OTP_DELIVERY_UNCONFIRMED", error: "Could not confirm code delivery. Check your inbox before requesting another code." };
      return err instanceof AiMagicOriginError ? { ok: false, error: err.message } : otpUnavailable();
    } finally { otpInFlight = false; }
  });

  ipcMain.handle("auth_verify_otp", async (e, req) => {
    guard(e);
    const parsed = verifySchema.safeParse(req);
    if (!parsed.success) return { ok: false, error: "Enter a valid email and 6-digit code." };
    if (otpInFlight) return otpBusy();
    const start = readAuthEnv();
    otpInFlight = true;
    let submitted = false;
    try {
      const baseUrl = normalizeBaseUrl(packaged ? DEFAULT_AIMAGIC_BASE_URL : parsed.data.baseUrl || start.baseUrl);
      const storage = store.checkOtpWrite();
      if (!storage.ok) return storage;
      const challenge = issuedOtp;
      if (!challenge || challenge.email.toLowerCase() !== parsed.data.email.toLowerCase() || challenge.baseUrl !== baseUrl ||
          challenge.account !== start.email || challenge.revision !== start.revision) return otpRequired();
      const body = { email: challenge.email, otp: parsed.data.otp, ...(challenge.protocol === "coatcard" ? { client: COATCARD_CLIENT } : {}) };
      if (parsed.data.referralCode) body.referralCode = parsed.data.referralCode;
      issuedOtp = null;
      submitted = true;
      const res = await backendFetch(baseUrl, "/auth/verify", { method: "POST", body });
      if (!isCurrent(start)) return changedSession();
      if (!res.ok) {
        // Retain the same challenge only when a response explicitly confirms code rejection/rate limiting.
        if ((res.status === 401 && res.data?.code === "OTP_INVALID") || res.status === 429) issuedOtp = challenge;
        if (res.status >= 500) return { ok: false, code: "OTP_VERIFY_UNCONFIRMED", error: "Could not confirm sign-in. Request a new code before trying again." };
        return { ok: false, error: friendlyError(res.status, res.data, "Invalid or expired verification code."), code: res.data?.code };
      }
      if (typeof res.data?.token !== "string" || !res.data.token.trim() || !matchingOtpReceipt(res.data, challenge.protocol)) {
        return { ok: false, code: "OTP_VERIFY_UNCONFIRMED", error: "AiMagic did not confirm the expected sign-in session. Request a new code before trying again." };
      }
      const written = await serialize(async () => {
        if (!isCurrent(start)) return null;
        await store.set("aimagic", {
          token: res.data.token,
          email: challenge.email,
          baseUrl,
        });
        revision++;
        verifiedQuota = null;
        const written = readAuthEnv();
        await syncSidecar();
        return written;
      });
      if (!written || !isCurrent(written)) return changedSession();
      const session = await fetchSessionState();
      const clearedWritten = session.sessionReason && session.sessionReason !== "account-unavailable" &&
        revision === written.revision + 1 && !readAuthEnv().token;
      if (!clearedWritten && !isCurrent(written)) return changedSession();
      if (session.sessionReason) return { ok: false, session, error: sessionProblem(session.sessionReason), code: "UNAUTHORIZED" };
      if (!session.authenticated) {
        return { ok: false, session, error: session.verification === "denied" ? "AiMagic denied access for this account." : "Sign-in was saved but could not be verified. Retry the session check.", code: session.verification === "denied" ? "UNAUTHORIZED" : "SESSION_UNAVAILABLE" };
      }
      notifySession?.(session);
      const message = session.sidecarSync === "pending" ? "Account verified and saved. The local integration is unavailable; retry its connection." : res.data.message || "Signed in successfully.";
      return { ok: true, session, message };
    } catch (err) {
      if (err instanceof AiMagicOriginError || err?.name === "SecretError") return { ok: false, error: err.message };
      return submitted
        ? { ok: false, code: "OTP_VERIFY_UNCONFIRMED", error: "Could not confirm sign-in. Request a new code before trying again." }
        : { ok: false, error: "Could not complete sign-in. Try again." };
    } finally { otpInFlight = false; }
  });

  ipcMain.handle("auth_logout", async (e) => {
    guard(e);
    // Snapshot only the existing session. Remote confirmation must never use a replacement token.
    const start = readAuthEnv();
    let session;
    try {
      session = await clearSession(start);
      if (!session) return { ok: false, error: "The session changed during sign-out. Try again if you still want to sign out." };
    } catch {
      return { ok: false, error: "Could not finish signing out on this device. Try again." };
    }

    const warnings = [];
    let remoteWarning = false;
    if (session.sidecarSync === "pending") warnings.push("Signed out on this device; local integration sync is pending.");
    if (start.token) {
      if (readAuthEnv().token === start.token) {
        remoteWarning = true;
        warnings.push("Signed out the previous local session; server sign-out could not be confirmed.");
      } else {
        try {
          const res = await backendFetch(start.baseUrl, "/auth/logout", { method: "POST", token: start.token, timeoutMs: 8000 });
          const confirmed = res.ok && res.data?.message === "Logged out successfully.";
          const alreadyEnded = res.status === 401 && res.data?.code === "UNAUTHORIZED" &&
            ["token_expired", "session_superseded", "invalid_token"].includes(res.data?.error);
          if (!confirmed && !alreadyEnded) {
            remoteWarning = true;
            warnings.push("Signed out locally; server sign-out could not be confirmed.");
          }
        } catch {
          remoteWarning = true;
          warnings.push("Signed out locally; server session could not be reached.");
        }
      }
    }
    // A late remote receipt cannot overwrite a newer local session in any caller.
    const stillSignedOut = revision === start.revision + 1 && !readAuthEnv().token;
    if (stillSignedOut && remoteWarning) notifyRemoteLogout?.("unconfirmed");
    return { ok: true, ...(stillSignedOut ? { session } : {}),
      ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
  });

  ipcMain.handle("auth_quota", async (e, key) => {
    guard(e);
    const binding = verifiedQuota;
    if (!binding || binding.key !== key || !isCurrent(binding.start)) return changedSession();
    const start = binding.start;
    const { token, baseUrl } = start;
    if (!token) return { ok: false, error: "Not signed in.", code: "UNAUTHORIZED" };
    try {
      const res = await backendFetch(baseUrl, "/v1/quota", { token });
      if (verifiedQuota !== binding || !isCurrent(start)) return changedSession();
      if (!res.ok) return { ok: false, error: "Could not load quota. Retry the quota check.", code: "QUOTA_UNAVAILABLE" };
      const parsedQuota = quotaSchema.safeParse(res.data);
      if (!parsedQuota.success) return { ok: false, error: "AiMagic returned unusable quota data. Try refreshing again.", code: "QUOTA_UNAVAILABLE" };
      return { ok: true, quota: parsedQuota.data };
    } catch {
      return verifiedQuota === binding && isCurrent(start) ? { ok: false, error: "Could not reach AiMagic for quota." } : changedSession();
    }
  });
}
