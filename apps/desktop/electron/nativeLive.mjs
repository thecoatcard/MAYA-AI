import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gatewayFetch, normalizeBaseUrl } from "@coatcard/models/gateway-policy";
import { boundedNativeLiveBuildVersion } from "../shared/nativeLiveBuildVersion.mjs";

export const LIVE_RECOVERY_DISCLOSURE = "The previous Live Voice renewal could not be confirmed. Continuing requests a new enrollment for this account on this device. This can sign out another Coatcard installation. Coatcard will not retry the previous credential.";
export const LIVE_DISCLOSURE = "Enabling voice on this device may sign out another Coatcard installation.";
const UNAVAILABLE = "AiMagic Live is not available for this account right now. Text Chat is still available.";
const NEEDS_SETUP = "AiMagic Live is available, but this device is not enrolled for the signed-in account. Open Settings and select Enable Live Voice.";
const GATEWAY_BLOCKED = "AiMagic Backend is not allowing Live Voice for this account right now. Check Live Voice setup in Settings.";
const CHECK_FAILED = "Could not check Live Voice availability. Check your connection and try again.";
const PROFILE_UNAVAILABLE = "Could not reach or verify your AiMagic account right now. Try again without signing out.";
const ACCOUNT_DENIED = "AiMagic is not allowing Live Voice for this account. Check your account access before trying again.";
const RENEWAL_EXPIRED = "Live Voice renewal has expired. Review recovery in Live Voice settings to enroll this device again.";
const CAPTURE_CANCELLED = "Voice start was cancelled.";
const EXPIRED_DISCLOSURE = "The saved Live Voice renewal has expired. Continuing requests a new enrollment for this account on this device. This can sign out another Coatcard installation.";
const SIGN_IN = "Sign in to AiMagic in Settings first.";
const SECURE = "Secure credential storage is required to enable AiMagic Live.";
const STORAGE_UNREADABLE = "This device's saved Live Voice enrollment could not be read. Nothing was changed. Restore access to your system's secure credential storage and check again. If it still fails, review the device in AiMagic before replacing its saved enrollment; keep the original encrypted data.";
const RENEWAL_NEEDED = "This device has a saved Live Voice enrollment. Start Live Voice to check and renew it; a new enrollment is not needed right now.";
const ENROLLMENT_UNCONFIRMED = "Could not confirm device enrollment. AiMagic may have enrolled this device. Check your AiMagic devices before trying again.";
const SUPERSEDED = "Another Coatcard installation took precedence. Review your AiMagic devices before trying to enroll this device again.";
const SERVICE_UNAVAILABLE = "The AiMagic enrollment service is temporarily unavailable. Check your AiMagic devices before trying again.";
const REPLACE_LOCAL = "This app profile has a saved Live Voice enrollment for a different AiMagic account. Continuing replaces that account's local enrollment on this device but does not revoke it on the server. The other account may need to enroll this device again.";
const REVOKED = "This device was revoked. Review and re-enroll to use AiMagic Live again.";
const ROTATION_UNCONFIRMED = "Could not confirm Live Voice renewal. Open Settings → Live Voice to review device recovery. The old renewal will not be retried.";
const TOKEN = /^[A-Za-z0-9._~-]{16,8192}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const emailKey = (email) => typeof email === "string" ? email.trim().toLowerCase() : "";
function knownExpiry(value) {
  if (typeof value !== "string") return null;
  const expiresAt = Date.parse(value);
  return Number.isFinite(expiresAt) && new Date(expiresAt).toISOString() === value ? expiresAt : null;
}

export function nativeLiveVault({ file, safeStorage }) {
  function available() {
    try { return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== "basic_text"; }
    catch { return false; }
  }
  function load() {
    if (!available()) throw new Error(SECURE);
    try {
      const saved = JSON.parse(safeStorage.decryptString(Buffer.from(fs.readFileSync(file, "utf8"), "base64")));
      if (!saved || !emailKey(saved.account) || !ID.test(saved.installationId) || !TOKEN.test(saved.accessToken) ||
          !TOKEN.test(saved.refreshToken) || !Number.isFinite(saved.expiresAt) ||
          (saved.refreshExpiresAt !== undefined && !Number.isFinite(saved.refreshExpiresAt))) throw new Error("Invalid stored installation");
      return saved;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw new Error("Saved AiMagic Live credentials could not be read.");
    }
  }
  function save(saved) {
    if (!available()) throw new Error(SECURE);
    const tmp = file + "." + randomUUID() + ".tmp";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(saved)).toString("base64"), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
    }
  }
  function clear() {
    try { fs.unlinkSync(file); } catch (err) { if (err?.code !== "ENOENT") throw err; }
  }
  function ensureWritable() {
    if (!available()) throw new Error(SECURE);
    const probe = file + "." + randomUUID() + ".check";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const marker = safeStorage.encryptString("AiMagic Live storage check");
      if (safeStorage.decryptString(marker) !== "AiMagic Live storage check") throw new Error(SECURE);
      fs.writeFileSync(probe, marker, { mode: 0o600, flag: "wx" });
      fs.unlinkSync(probe);
    } catch {
      try { fs.unlinkSync(probe); } catch { /* no temporary marker remains writable */ }
      throw new Error(SECURE);
    }
  }
  return { available, ensureWritable, load, save, clear };
}

/** Only Electron main owns native registration, refresh tokens, and consent. Never return credentials to renderer. */
export function nativeLiveController({ auth, vault, confirm, deliver, platform, version, fetch, now = Date.now }) {
  const appVersion = boundedNativeLiveBuildVersion(version);
  let tail = Promise.resolve();
  let epoch = 0;
  let captureEpoch = 0;
  let revokedDevice = "";
  const deviceKey = (s, device) => JSON.stringify([s.origin, s.account, device.installationId]);
  const expiredRenewal = (device) => Number.isFinite(device.refreshExpiresAt) && device.refreshExpiresAt <= now();
  function readDevice() {
    try { return { ok: true, device: vault.load() }; }
    catch { return { ok: false, reason: "storage-unreadable", error: STORAGE_UNREADABLE }; }
  }
  async function enrollmentFailure(res) {
    let body;
    try { body = await res.json(); } catch { /* No reliable response code. */ }
    if (res.status === 409 && body?.code === "SESSION_SUPERSEDED") return { ok: false, reason: "superseded", error: SUPERSEDED };
    if ((res.status === 403 && ["ACCOUNT_UNAVAILABLE", "ACCOUNT_BLOCKED"].includes(body?.code)) ||
        (res.status === 401 && body?.error === "account_unavailable")) return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
    if (res.status === 503 && body?.code === "GATEWAY_UNAVAILABLE") return { ok: false, reason: "gateway-unavailable", error: GATEWAY_BLOCKED };
    if (res.status === 503 && body?.code === "UNAVAILABLE") return { ok: false, reason: "check-failed", error: SERVICE_UNAVAILABLE };
    if (res.status === 401 && ["token_expired", "invalid_token", "session_superseded"].includes(body?.error)) {
      return { ok: false, reason: "sign-in", error: SIGN_IN };
    }
    return { ok: false, reason: "enrollment-unknown", error: ENROLLMENT_UNCONFIRMED };
  }
  function serial(work) {
    const task = tail.then(work, work);
    tail = task.catch(() => {});
    return task;
  }
  function cancelCapture() {
    captureEpoch++;
    return deliver(null);
  }
  function forCapture(work) {
    return () => {
      const generation = captureEpoch;
      return serial(() => work(() => generation !== captureEpoch));
    };
  }
  function same(session) {
    const current = auth();
    return current.AIMAGIC_TOKEN === session.token &&
      emailKey(current.AIMAGIC_EMAIL) === session.configuredAccount &&
      normalizeBaseUrl(current.AIMAGIC_BASE_URL) === session.origin && session.epoch === epoch;
  }
  function pendingDeviceMatches(session, device) {
    if (!same(session)) return false;
    const current = vault.load();
    return current?.rotationPending === true && current.revocationConfirmed !== true &&
      current.account === session.account && current.installationId === device.installationId &&
      current.refreshToken === device.refreshToken && current.accessToken === device.accessToken &&
      current.expiresAt === device.expiresAt && current.refreshExpiresAt === device.refreshExpiresAt;
  }
  async function request(origin, route, token, body) {
    return gatewayFetch(origin, route, {
      method: body ? "POST" : "GET",
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    }, fetch);
  }
  async function context() {
    const sessionEpoch = epoch;
    const env = auth();
    if (!env.AIMAGIC_TOKEN) return { ok: false, reason: "sign-in", error: SIGN_IN };
    const origin = normalizeBaseUrl(env.AIMAGIC_BASE_URL);
    const session = { ok: true, origin, token: env.AIMAGIC_TOKEN, configuredAccount: emailKey(env.AIMAGIC_EMAIL), epoch: sessionEpoch };
    try {
      const reply = await request(origin, "/auth/me", env.AIMAGIC_TOKEN);
      const body = await reply.json();
      if (!same(session)) return { ok: false, reason: "sign-in", error: SIGN_IN };
      if (reply.status === 401 && ["token_expired", "invalid_token", "session_superseded"].includes(body?.error)) {
        return { ok: false, reason: "sign-in", error: SIGN_IN };
      }
      if ((reply.status === 401 && body?.error === "account_unavailable") || (reply.status === 403 && body?.code === "ACCOUNT_BLOCKED")) {
        return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
      }
      const account = reply.ok ? emailKey(body?.email) : "";
      if (account) return { ...session, account };
    } catch { /* Temporary check failure is not a signed-out state. */ }
    return { ok: false, reason: "check-failed", error: PROFILE_UNAVAILABLE };
  }
  async function availability(s) {
    try {
      const response = await request(s.origin, "/auth/v2/coatcard/live/availability", s.token);
      if (!same(s) || response.status === 401) return { ok: false, reason: "sign-in", error: SIGN_IN };
      if (response.status === 403) return { ok: false, reason: "gateway-unavailable", error: GATEWAY_BLOCKED };
      if (!response.ok) return { ok: false, reason: "check-failed", error: CHECK_FAILED };
      const body = await response.json();
      if (!same(s)) return { ok: false, reason: "sign-in", error: SIGN_IN };
      if (body?.available === true) return { ok: true };
      if (body?.available === false) return { ok: false, reason: "gateway-unavailable", error: GATEWAY_BLOCKED };
      return { ok: false, reason: "check-failed", error: CHECK_FAILED };
    } catch { return { ok: false, reason: "check-failed", error: CHECK_FAILED }; }
  }
  function nativeSession(body, account, installationId) {
    const id = body?.installation_id ?? installationId;
    if (!ID.test(id ?? "") || (installationId && id !== installationId) || (body?.product != null && body.product !== "coatcard") ||
        (!installationId && body?.product !== "coatcard") || !TOKEN.test(body?.access_token ?? "") || !TOKEN.test(body?.refresh_token ?? "") ||
        !Number.isFinite(body?.access_expires_in) || body.access_expires_in <= 0) throw new Error(UNAVAILABLE);
    const issuedAt = now();
    const refreshExpiresAt = knownExpiry(body.refresh_expires_at);
    if (body.refresh_expires_at !== undefined && (refreshExpiresAt === null || refreshExpiresAt <= issuedAt)) {
      throw new Error(UNAVAILABLE);
    }
    return { account, installationId: id, accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: issuedAt + body.access_expires_in * 1000,
      ...(refreshExpiresAt !== null ? { refreshExpiresAt } : {}) };
  }
  async function nativeStatus(s, device) {
    const res = await request(s.origin, "/v1/ai/status", device.accessToken);
    let body = null;
    try { body = await res.json(); } catch { /* Unknown status is not revocation. */ }
    if (!same(s)) return "unavailable";
    if (res.status === 401 && body?.error === "installation_revoked") { revokedDevice = deviceKey(s, device); return "revoked"; }
    if (res.status === 401 && body?.error === "token_expired") return "expired";
    if (res.status === 401 && body?.error === "account_unavailable") return "denied";
    return res.ok && body?.product === "coatcard" && body.capabilities?.live === true ? "ready" : "unavailable";
  }

  return {
    status: () => serial(async () => {
      try {
        const session = await context();
        if (!session.ok) return { available: false, enrolled: false, reason: session.reason, error: session.error };
        if (!vault.available()) return { available: false, enrolled: false, reason: "storage", error: SECURE };
        const local = readDevice();
        if (!local.ok) return { available: false, enrolled: false, reason: local.reason, error: local.error };
        const existing = local.device;
        const own = existing?.account === session.account;
        const eligible = await availability(session);
        if (!eligible.ok) return { available: false, enrolled: false, enrollment: "unavailable", reason: eligible.reason, error: eligible.error };
        const knownLocalRevocation = own && (existing.revocationConfirmed === true || revokedDevice === deviceKey(session, existing));
        let liveStatus = null;
        if (own && !knownLocalRevocation && existing.expiresAt > now()) {
          try { liveStatus = await nativeStatus(session, existing); }
          catch { liveStatus = "unavailable"; }
        }
        if (!same(session)) return { available: false, enrolled: false, reason: "sign-in", error: SIGN_IN };
        if (liveStatus === "revoked") revokedDevice = deviceKey(session, existing);
        if (knownLocalRevocation || liveStatus === "revoked") {
          return { available: false, enrolled: false, enrollment: "revoked", reason: "revoked", canReenroll: true, error: REVOKED };
        }
        if (liveStatus === "denied") return { available: false, enrolled: false, reason: "account-denied", error: ACCOUNT_DENIED };
        if (own && expiredRenewal(existing)) return { available: false, enrolled: false, reason: "renewal-expired", canRecover: true, error: RENEWAL_EXPIRED };
        if (own && existing.rotationPending) return { available: false, enrolled: false, reason: "renewal-unknown", canRecover: true, error: ROTATION_UNCONFIRMED };
        if (liveStatus === "expired" || (own && existing.expiresAt <= now())) {
          return { available: false, enrolled: true, enrollment: "enrolled", reason: "renewal-needed", error: RENEWAL_NEEDED };
        }
        if (liveStatus === "unavailable") return { available: false, enrolled: false, enrollment: "unavailable", reason: "unavailable", error: UNAVAILABLE };
        return { available: true, enrolled: own, enrollment: own ? "enrolled" : "not_enrolled" };
      } catch { return { available: false, enrolled: false, reason: "unavailable", error: UNAVAILABLE }; }
    }),
    enroll: () => serial(async () => {
      try {
        const session = await context();
        if (!session.ok) return session;
        if (!vault.available()) return { ok: false, reason: "storage", error: SECURE };
        const local = readDevice();
        if (!local.ok) return local;
        const eligible = await availability(session);
        if (!eligible.ok) return eligible;
        const existing = local.device;
        const own = existing?.account === session.account;
        const knownRevoked = own && (existing.revocationConfirmed === true || revokedDevice === deviceKey(session, existing));
        const renewalExpired = own && expiredRenewal(existing) && !knownRevoked;
        const needsRecovery = own && (existing.rotationPending === true || renewalExpired) && !knownRevoked;
        if (own && !needsRecovery) {
          if (!knownRevoked && existing.expiresAt <= now() + 30_000) return { ok: false, reason: "renewal-needed", error: RENEWAL_NEEDED };
          const existingStatus = knownRevoked ? "revoked" : await nativeStatus(session, existing);
          if (!same(session)) return { ok: false, error: SIGN_IN };
          if (existingStatus === "denied") return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
          if (existingStatus === "expired") return { ok: false, reason: "renewal-needed", error: RENEWAL_NEEDED };
          if (existingStatus !== "revoked") return existingStatus === "ready"
            ? { ok: true } : { ok: false, error: UNAVAILABLE };
        }
        if (renewalExpired && existing.expiresAt > now()) {
          const status = await nativeStatus(session, existing);
          if (!same(session)) return { ok: false, error: SIGN_IN };
          if (status === "denied") return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
          if (status === "unavailable") return { ok: false, reason: "check-failed", error: CHECK_FAILED };
        }
        const disclosure = renewalExpired ? EXPIRED_DISCLOSURE : needsRecovery ? LIVE_RECOVERY_DISCLOSURE : LIVE_DISCLOSURE;
        if (!(await confirm(existing && !own ? REPLACE_LOCAL + " " + disclosure : disclosure))) return { ok: false, cancelled: true };
        if (!same(session)) return { ok: false, error: SIGN_IN };
        try { vault.ensureWritable(); } catch { return { ok: false, error: SECURE }; }
        let res;
        try {
          res = await request(session.origin, "/auth/v2/installations/session", session.token,
            { product: "coatcard", purpose: "coatcard_live", platform, version });
        } catch {
          return { ok: false, reason: "enrollment-unknown", error: ENROLLMENT_UNCONFIRMED };
        }
        if (!same(session)) return { ok: false, error: SIGN_IN };
        if (!res.ok) {
          const failure = await enrollmentFailure(res);
          return same(session) ? failure : { ok: false, error: SIGN_IN };
        }
        let device;
        try {
          const body = await res.json();
          if (body?.user !== undefined && emailKey(body.user?.email) !== session.account) throw new Error("Enrollment identity mismatch");
          device = nativeSession(body, session.account);
        } catch {
          return { ok: false, reason: "enrollment-unknown", error: ENROLLMENT_UNCONFIRMED };
        }
        if (!same(session)) return { ok: false, error: SIGN_IN };
        try { vault.save(device); revokedDevice = ""; } catch {
          return { ok: false, error: "AI Magic accepted enrollment, but this device could not save the credentials securely. Text Chat is still available." };
        }
        return { ok: true };
      } catch { return { ok: false, error: UNAVAILABLE }; }
    }),
    prepare: forCapture(async (cancelled) => {
      const stopped = { ok: false, error: CAPTURE_CANCELLED };
      try {
        if (cancelled()) return stopped;
        const session = await context();
        if (cancelled()) return stopped;
        if (!session.ok) return session;
        if (!vault.available()) return { ok: false, reason: "storage", error: SECURE };
        const local = readDevice();
        if (!local.ok) return local;
        let device = local.device;
        if (device?.account !== session.account) {
          const eligible = await availability(session);
          if (cancelled()) return stopped;
          return eligible.ok ? { ok: false, reason: "not-enrolled", error: NEEDS_SETUP } : eligible;
        }
        if (device.revocationConfirmed === true || revokedDevice === deviceKey(session, device)) return { ok: false, reason: "revoked", error: REVOKED };
        if (expiredRenewal(device)) return { ok: false, reason: "renewal-expired", error: RENEWAL_EXPIRED };
        if (device.rotationPending) return { ok: false, reason: "renewal-unknown", error: ROTATION_UNCONFIRMED };
        // Cover the ten-minute call plus setup using the 15-minute native token.
        const initialStatus = device.expiresAt <= now() + 11 * 60_000 ? "expired" : await nativeStatus(session, device);
        if (cancelled()) return stopped;
        if (initialStatus === "revoked" || revokedDevice === deviceKey(session, device)) return { ok: false, reason: "revoked", error: REVOKED };
        if (initialStatus === "denied") return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
        if (initialStatus === "expired") {
          const eligible = await availability(session);
          if (cancelled()) return stopped;
          if (!eligible.ok) return eligible;
          try { vault.ensureWritable(); } catch { return { ok: false, error: SECURE }; }
          if (!same(session)) return { ok: false, error: SIGN_IN };
          if (expiredRenewal(device)) return { ok: false, reason: "renewal-expired", error: RENEWAL_EXPIRED };
          // Keep the previous encrypted record but make it unusable before a request
          // can consume its refresh token. A failed atomic save is pre-dispatch.
          try { vault.save({ ...device, rotationPending: true }); }
          catch { return { ok: false, error: SECURE }; }
          if (expiredRenewal(device)) return { ok: false, reason: "renewal-expired", error: RENEWAL_EXPIRED };
          try {
            const res = await request(session.origin, "/auth/v2/installations/refresh", null, {
              refresh_token: device.refreshToken, installation_id: device.installationId,
            });
            const body = await res.json();
            if (!pendingDeviceMatches(session, device)) return cancelled() ? stopped : { ok: false, error: SIGN_IN };
            if (!res.ok) {
              if (cancelled()) return stopped;
              if (res.status === 401 && body?.error === "installation_revoked") {
                revokedDevice = deviceKey(session, device);
                // Keep the unusable record encrypted; recovery can recognize an authoritative revocation after restart.
                try { vault.save({ ...device, rotationPending: true, revocationConfirmed: true }); } catch { /* in-memory marker still blocks use */ }
                return { ok: false, reason: "revoked", error: REVOKED };
              }
              return { ok: false, error: ROTATION_UNCONFIRMED };
            }
            const hasAccount = body?.user !== undefined;
            // A stopped capture can reconcile only a complete, exact server receipt
            // for the still-owned pending record. It never authorizes that capture.
            if ((hasAccount && emailKey(body.user?.email) !== session.account) ||
                (cancelled() && (!hasAccount || body.installation_id !== device.installationId ||
                  body.product !== "coatcard" || body.refresh_expires_at === undefined))) {
              return cancelled() ? stopped : { ok: false, error: ROTATION_UNCONFIRMED };
            }
            const replacement = nativeSession(body, session.account, device.installationId);
            if (replacement.refreshToken === device.refreshToken) return cancelled() ? stopped : { ok: false, error: ROTATION_UNCONFIRMED };
            vault.save(replacement);
            device = replacement;
            if (cancelled()) return stopped;
          } catch { return cancelled() ? stopped : { ok: false, error: ROTATION_UNCONFIRMED }; }
        } else if (initialStatus !== "ready") return { ok: false, error: UNAVAILABLE };
        const status = initialStatus === "expired" ? await nativeStatus(session, device) : initialStatus;
        if (cancelled()) return stopped;
        if (!same(session)) return { ok: false, error: SIGN_IN };
        if (status === "denied") return { ok: false, reason: "account-denied", error: ACCOUNT_DENIED };
        if (status !== "ready") return { ok: false, error: status === "revoked" ? REVOKED : UNAVAILABLE };
        await deliver({
          installationId: device.installationId, accessToken: device.accessToken,
          ...(appVersion ? { appVersion } : {}),
        });
        if (cancelled() || !same(session)) {
          await deliver(null);
          return cancelled() ? stopped : { ok: false, error: SIGN_IN };
        }
        return { ok: true };
      } catch { return cancelled() ? stopped : { ok: false, error: UNAVAILABLE }; }
    }),
    cancelCapture,
    invalidate() {
      epoch++;
      return cancelCapture();
    },
  };
}
