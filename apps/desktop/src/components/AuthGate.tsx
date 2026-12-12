import { useEffect, useState, type FormEvent } from "react";
import { getAuthApi, type AuthSession } from "../lib/auth.js";
import { SpinnerIcon } from "./Icons.js";
import { WindowControls } from "./TitleBar.js";
import { APP_NAME } from "../lib/appName.js";

function SignInWindow({ children }: { children: React.ReactNode }) {
  return <div className="shell" style={{ gridTemplateRows: "var(--titlebar-h) minmax(0, 1fr)" }}>
    <header className="titlebar">
      <div className="tb-title"><strong>{APP_NAME}</strong></div>
      <div className="tb-spacer" /><WindowControls />
    </header>
    <div style={{ display: "grid", placeItems: "center", overflow: "auto", padding: 24, background: "var(--bg)", color: "var(--fg)" }}>
      {children}
    </div>
  </div>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_SECONDS = 60;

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

  useEffect(() => {
    if (!auth) return;
    let alive = true;
    let changed = false;
    const showSession = (s: AuthSession) => {
      if (!alive) return;
      setSession(s);
      setStep("email"); setOtp(""); setReferral(""); setCooldown(0);
      setEmail(s.email ?? "");
      setError(s.authenticated ? null : s.warning || (s.expired ? "Your session ended. Sign in again to continue." : null));
    };
    const off = auth.onSessionChanged((s) => { changed = true; showSession(s); });
    void auth.status().then((s) => { if (!changed) showSession(s); }).catch(() => {
      if (alive && !changed) showSession({ authenticated: false, email: null, role: null, plan: null, baseUrl: "", quota: null, warning: "Could not restore your session. Please sign in again." });
    });
    return () => { alive = false; off(); };
  }, [auth]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  if (!auth) return <>{children}</>;

  if (session === null) {
    return (
      <SignInWindow>
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13.5, opacity: 0.8 }}>
          <SpinnerIcon size={16} className="spin" />
          <span>Restoring AiMagic session…</span>
        </div>
      </SignInWindow>
    );
  }

  if (session.authenticated) return <>{children}</>;

  const sendOtp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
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
        setError(res.error || "Could not send verification code.");
        return;
      }
      setEmail(res.email || trimmed);
      setStep("code");
      setOtp("");
      setCooldown(RESEND_SECONDS);
    } catch {
      setError("Could not request a verification code. Please try again.");
    } finally {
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
      const res = await auth.verifyOtp({
        email: email.trim(),
        otp: digits,
        ...(referral.trim() ? { referralCode: referral.trim() } : {}),
      });
      if (!res.ok) {
        setError(res.error || "Invalid verification code.");
        setOtp("");
        return;
      }
      if (res.session) setSession(res.session);
    } catch {
      setError("Could not verify this code. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SignInWindow>
      <main style={{
        width: "100%", maxWidth: 392, padding: 30,
        background: "var(--panel)",
        border: "1px solid var(--border-soft)",
        borderRadius: 14, boxShadow: "var(--shadow)",
      }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 18, letterSpacing: "-0.02em" }}>
          {APP_NAME} <span style={{ opacity: 0.55, fontWeight: 400 }}>· AiMagic</span>
        </div>

        {step === "email" ? (
          <form onSubmit={(e) => void sendOtp(e)} noValidate>
            <h1 style={{ margin: "0 0 6px", fontSize: 21, fontWeight: 600 }}>Sign in to AiMagic</h1>
            <p style={{ margin: "0 0 20px", fontSize: 13, opacity: 0.72, lineHeight: 1.5 }}>
              Sign in with your email to use AI models, voice, and embeddings with your AiMagic quota.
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

        {error && (
          <p role="alert" style={{
            margin: "14px 0 0", padding: "8px 10px", borderRadius: 8,
            background: "color-mix(in srgb, var(--bad) 12%, transparent)", border: "1px solid color-mix(in srgb, var(--bad) 30%, transparent)",
            color: "var(--bad)", fontSize: 12.5,
          }}>
            {error}
          </p>
        )}
      </main>
    </SignInWindow>
  );
}
