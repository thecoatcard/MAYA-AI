import { createContext, useEffect, useRef, useState, type FormEvent } from "react";
import { getAuthApi, type AuthSession } from "../lib/auth.js";
import { SpinnerIcon } from "./Icons.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_SECONDS = 60;
const REMOTE_LOGOUT_WARNING_MS = 15_000;
const SESSION_HELP = {
  expired: "Your AiMagic session expired. Sign in again.",
  superseded: "A newer AiMagic sign-in replaced this session. Sign in again to use this device.",
  invalid: "The saved AiMagic sign-in is no longer valid. Sign in again.",
  "account-unavailable": "AiMagic denied access for the saved account. Check your account access before trying again.",
};
// Renderer-only scope; never use the account token as a cache key.
export const MarketplaceIdentity = createContext<string | null>(null);

export function AuthGate({ children }: { children: React.ReactNode }) {
  const auth = getAuthApi();
  const [session, setSession] = useState<AuthSession | null>(auth ? null : { authenticated: true, email: null, role: null, plan: null, baseUrl: "https://aimagicbackend.onrender.com", quota: null });
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [referral, setReferral] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [remoteLogoutWarning, setRemoteLogoutWarning] = useState(false);
  const authGeneration = useRef(0);

  useEffect(() => {
    if (!auth) return;
    let alive = true;
    let warningTimer: ReturnType<typeof setTimeout> | undefined;
    const clearWarning = () => { clearTimeout(warningTimer); setRemoteLogoutWarning(false); };
    const offRemote = auth.onRemoteLogoutWarning?.((status) => {
      if (!alive || status !== "unconfirmed") return;
      clearTimeout(warningTimer);
      setRemoteLogoutWarning(true);
      warningTimer = setTimeout(() => setRemoteLogoutWarning(false), REMOTE_LOGOUT_WARNING_MS);
    });
    const request = ++authGeneration.current;
    void auth.status().then((s) => { if (alive && request === authGeneration.current) setSession(s); }).catch(() => {
      if (alive && request === authGeneration.current) setSession({ authenticated: false, verification: "unverified", email: null, role: null, plan: null, baseUrl: "https://aimagicbackend.onrender.com", quota: null });
    });
    const off = auth.onSessionChanged((s) => {
      if (!alive) return;
      authGeneration.current++;
      setSession(s);
      if (s.authenticated) {
        clearWarning();
        setStep("email");
        setOtp("");
        setError(null);
      } else if (s.sessionReason || s.expired || s.verification === "denied") {
        setStep("email");
        setOtp("");
        setError(null);
      }
    });
    return () => { alive = false; authGeneration.current++; clearTimeout(warningTimer); offRemote?.(); off(); };
  }, [auth]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  if (!auth) return <>{children}</>;

  if (session === null) {
    return (
      <div style={{ display: "grid", placeItems: "center", height: "100vh", background: "var(--bg)", color: "var(--fg)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13.5, opacity: 0.8 }}>
          <SpinnerIcon size={16} className="spin" />
          <span>Restoring AiMagic session…</span>
        </div>
      </div>
    );
  }

  const logoutNotice = remoteLogoutWarning && !session.authenticated && <p role="status">Signed out on this device. Server sign-out could not be confirmed.</p>;
  if (session.sidecarSync === "pending" || session.verification === "unverified" || session.offline) {
    const pending = session.sidecarSync === "pending";
    const label = pending ? (session.authenticated ? "Account verified and saved. Local integration sync is pending." : session.verification === "signed-out" ? "Signed out on this device. Local integration sync is pending." : "Local integration sync is pending.") : "Saved sign-in could not be verified. Check your connection and retry.";
    return <main role="status" style={{ display: "grid", placeContent: "center", gap: 12, height: "100vh" }}>
      <p>{label}</p>
      {logoutNotice}
      <p className="muted small">Resolve the connection to open Settings → Live Voice. No device setup can run until sign-in is verified.</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={busy} onClick={() => {
        setBusy(true);
        const request = ++authGeneration.current;
        void auth.status().then(s => { if (request === authGeneration.current) setSession(s); }).catch(() => setError("Could not check the session. Try again.")).finally(() => setBusy(false));
      }}>{busy ? "Checking…" : "Retry connection"}</button>
      {!pending && <button type="button" disabled={busy} onClick={() => {
        setBusy(true);
        const request = ++authGeneration.current;
        void auth.logout().then(result => { if (request === authGeneration.current) { if (result.session) setSession(result.session); else setError(result.error || "Could not sign out."); } }).catch(() => setError("Could not sign out. Try again.")).finally(() => setBusy(false));
      }}>Sign out on this device</button>}
    </main>;
  }
  if (session.authenticated) {
    const scope = JSON.stringify([session.baseUrl, session.email?.trim().toLowerCase() ?? null]);
    return <MarketplaceIdentity.Provider key={scope} value={scope}>{children}</MarketplaceIdentity.Provider>;
  }
  const sessionHelp = session.sessionReason ? SESSION_HELP[session.sessionReason]
    : session.expired ? SESSION_HELP.expired : session.verification === "denied" ? SESSION_HELP["account-unavailable"] : null;

  const sendOtp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || cooldown > 0) return;
    const trimmed = email.trim();
    if (!EMAIL_RE.test(trimmed)) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await auth.requestOtp({ email: trimmed });
      if (!res.ok) {
        if (res.retryAt) setCooldown(Math.max(0, Math.ceil((res.retryAt - Date.now()) / 1000)));
        setError(res.error || "Could not send verification code.");
        return;
      }
      setEmail(res.email || trimmed);
      setStep("code");
      setCooldown(RESEND_SECONDS);
    } catch { setError("Could not confirm code delivery. Check your inbox before trying again."); } finally {
      setBusy(false);
    }
  };

  const submitVerify = async (e?: FormEvent, codeOverride?: string) => {
    e?.preventDefault();
    if (busy) return;
    const digits = (codeOverride ?? otp).replace(/\D/g, "");
    if (digits.length !== 6) {
      setError("Enter the 6-digit code sent to your email.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const request = ++authGeneration.current;
      const res = await auth.verifyOtp({
        email: email.trim(),
        otp: digits,
        ...(referral.trim() ? { referralCode: referral.trim() } : {}),
      });
      if (request !== authGeneration.current) return;
      if (!res.ok) {
        if (res.session) setSession(res.session);
        setError(res.error || "Invalid verification code.");
        setOtp("");
        return;
      }
      if (res.session) {
        setSession(res.session);
        if (res.session.verification === "denied") { setStep("email"); setOtp(""); setError("AiMagic denied access for this account."); }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      position: "fixed", inset: 0, zIndex: 9999,
      display: "grid", placeItems: "center", padding: 24,
      background: "var(--bg)", color: "var(--fg)",
      fontFamily: "var(--font-sans, Inter, system-ui, sans-serif)",
    }}>
      <main style={{
        width: "100%", maxWidth: 392, padding: 30,
        background: "var(--panel)",
        border: "1px solid var(--border-soft)",
        borderRadius: 14, boxShadow: "var(--shadow)",
      }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 18, letterSpacing: "-0.02em" }}>
          Coatcard AI <span style={{ opacity: 0.55, fontWeight: 400 }}>· AiMagic</span>
        </div>

        {session.offline ? (
          <div>
            <p role="alert">AiMagic session verification is temporarily unavailable.</p>
            <button type="button" className="btn primary" disabled={busy} onClick={async () => {
              setBusy(true);
              const request = ++authGeneration.current;
              try { const state = await auth.status(); if (request === authGeneration.current) setSession(state); } catch { /* Retain the unverified state. */ }
              finally { setBusy(false); }
            }}>Retry session check</button>
          </div>
        ) : step === "email" ? (
          <form onSubmit={(e) => void sendOtp(e)} noValidate>
            <h1 style={{ margin: "0 0 6px", fontSize: 21, fontWeight: 600 }}>Sign in to AiMagic</h1>
            <p style={{ margin: "0 0 20px", fontSize: 13, opacity: 0.72, lineHeight: 1.5 }}>
              Sign in with your email to use AI models and embeddings. After signing in, open Settings → Live Voice to check and enable voice on this device.
            </p>
            <label htmlFor="cc-auth-email" style={{ display: "block", fontSize: 12.5, fontWeight: 500, marginBottom: 6 }}>Email</label>
            <input
              id="cc-auth-email"
              className="field"
              type="email"
              autoComplete="email"
              placeholder="you@company.com"
              value={email}
              disabled={busy}
              onChange={(e) => { setEmail(e.target.value); setError(null); }}
              style={{ width: "100%", height: 38, marginBottom: 14 }}
              autoFocus
            />
            <button type="submit" className="btn primary" disabled={busy} style={{ width: "100%", height: 38 }}>
              {busy ? "Sending code…" : "Continue with email"}
            </button>
          </form>
        ) : (
          <form onSubmit={(e) => void submitVerify(e)} noValidate>
            <h1 style={{ margin: "0 0 6px", fontSize: 21, fontWeight: 600 }}>Check your email</h1>
            <p style={{ margin: "0 0 18px", fontSize: 13, opacity: 0.72, lineHeight: 1.5 }}>
              Enter the 6-digit code sent to <strong style={{ opacity: 1 }}>{email}</strong>.
            </p>
            <label htmlFor="cc-auth-otp" style={{ display: "block", fontSize: 12.5, fontWeight: 500, marginBottom: 6 }}>Verification code</label>
            <input
              id="cc-auth-otp"
              className="field"
              type="text"
              inputMode="numeric"
              maxLength={6}
              autoComplete="one-time-code"
              placeholder="000000"
              value={otp}
              disabled={busy}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                setOtp(digits);
                setError(null);
                if (digits.length === 6) void submitVerify(undefined, digits);
              }}
              style={{ width: "100%", height: 46, textAlign: "center", fontSize: 22, letterSpacing: "0.4em", fontFamily: "monospace", marginBottom: 12 }}
              autoFocus
            />
            <details style={{ marginBottom: 14, fontSize: 12.5 }}>
              <summary style={{ cursor: "pointer", opacity: 0.72 }}>Have a referral code?</summary>
              <input
                className="field"
                type="text"
                placeholder="Referral code (optional)"
                value={referral}
                disabled={busy}
                onChange={(e) => setReferral(e.target.value)}
                style={{ width: "100%", height: 34, marginTop: 8 }}
              />
            </details>
            <button type="submit" className="btn primary" disabled={busy} style={{ width: "100%", height: 38 }}>
              {busy ? "Signing in…" : "Verify and continue"}
            </button>
            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 14, fontSize: 12.5 }}>
              <button type="button" className="btn quiet small" disabled={busy || cooldown > 0} onClick={() => void sendOtp()}>
                {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
              </button>
              <button type="button" className="btn quiet small" disabled={busy} onClick={() => { setStep("email"); setOtp(""); setError(null); }}>
                Use another email
              </button>
            </div>
          </form>
        )}

        {logoutNotice}
        {(error || sessionHelp) && (
          <p role="alert" style={{
            margin: "14px 0 0", padding: "8px 10px", borderRadius: 8,
            background: "color-mix(in srgb, var(--bad) 12%, transparent)", border: "1px solid color-mix(in srgb, var(--bad) 30%, transparent)",
            color: "var(--bad)", fontSize: 12.5,
          }}>
            {error || sessionHelp}
          </p>
        )}
      </main>
    </div>
  );
}
