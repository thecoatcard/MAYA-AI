import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useEvent, useRequest, useTransport } from "../../hooks/useTransport.js";
import { RequestStatus } from "../../components/PageShell.js";
import { AlertIcon, CheckCircleIcon, ChevronDown, PlugIcon, RefreshIcon } from "../../components/Icons.js";
import { ENV_NAMES, badgeOf, getSecretsApi, type ConnStatus, type SecretService, type SecretsApi, type SecretsStatus } from "../../lib/secrets.js";
import { formatResetTime, getAuthApi, type AiMagicQuota, type AuthSession } from "../../lib/auth.js";
import { validateDecisionModel, validateModels } from "../../lib/settings/secretsForm.js";
import { fmtClock } from "../../lib/message.js";
import { hasUnsavedChanges } from "./formState.js";
import type { SettingsInfo } from "../../lib/types.js";
import { Banner, Input } from "../../ui/index.js";
import { Group, Row } from "./ui.js";
import { ComposioSection } from "./ComposioSection.js";
import { readVoiceTransport, VOICE_PREFERENCE_UNAVAILABLE, VOICE_TRANSPORT_KEY, type VoiceTransport } from "../../../shared/liveAvailability.js";

/* ---------------- data ---------------- */

function useConnectionsData() {
  const tp = useTransport();
  const api = useMemo(() => getSecretsApi(tp), [tp]);
  const conns = useRequest<ConnStatus[]>("connections.status");
  const info = useRequest<SettingsInfo>("settings.get");
  const [sec, setSec] = useState<SecretsStatus | null>(null);
  const loadSec = useCallback(async () => {
    if (!api) return;
    try { setSec(await api.status()); } catch { setSec({ available: false, reason: "Secure storage could not be checked.", services: {} }); }
  }, [api]);
  useEffect(() => { void loadSec(); }, [loadSec]);
  const reloadConns = conns.reload;
  const refresh = useCallback(() => { reloadConns(); void loadSec(); }, [reloadConns, loadSec]);
  useEvent("connections.changed", refresh);
  const canEdit = !!api && sec?.available === true;
  return { tp, api, conns, info, sec, canEdit, refresh };
}
type Data = ReturnType<typeof useConnectionsData>;

interface TestResult { ok: boolean; message: string; at: number }
function useTester(service: SecretService) {
  const tp = useTransport();
  const [busy, setBusy] = useState<number | "all" | null>(null);
  const [res, setRes] = useState<Record<string, TestResult>>({});
  const run = async (index?: number) => {
    const k = index === undefined ? "all" : String(index);
    setBusy(index ?? "all");
    try {
      const r = await tp.request<{ ok: boolean; message: string }>("connections.test", index === undefined ? { service } : { service, index });
      setRes((p) => ({ ...p, [k]: { ok: !!r?.ok, message: r?.ok ? "Connection works." : "Connection could not be verified.", at: Date.now() } }));
    } catch { setRes((p) => ({ ...p, [k]: { ok: false, message: "Connection could not be verified.", at: Date.now() } })); }
    finally { setBusy(null); }
  };
  return { busy, res, run };
}

function LastTest({ r }: { r?: TestResult }) {
  if (!r) return null;
  return <p className={`set-test ${r.ok ? "ok" : "bad"}`} role="status">{r.ok ? <CheckCircleIcon size={14} /> : <AlertIcon size={14} />}<span>{r.ok ? "Test passed" : "Test failed"} at {fmtClock(r.at)}: {r.message}</span></p>;
}

/* ---------------- shared pieces ---------------- */

function Card({ id, icon, title, conn, children, actions }: { id: string; icon: ReactNode; title: string; conn: ConnStatus | undefined; children: ReactNode; actions?: ReactNode }) {
  const b = badgeOf(conn);
  return (
    <section className="set-conn" id={`conn-${id}`} aria-label={title}>
      <header className="set-conn-head">
        <span className="set-conn-ic" aria-hidden="true">{icon}</span>
        <div className="grow"><h3 className="set-conn-title">{title}</h3>{conn?.detail && <div className="muted small ellipsis">{conn.detail}</div>}</div>
        <span className={`set-badge ${b.tone}`} data-status={b.tone}>{b.label}</span>
        {actions}
      </header>
      {children}
    </section>
  );
}

const EnvNote = ({ service }: { service: SecretService }) => (
  <Banner tone="info">Loaded from your <code className="md-code">.env</code> file ({ENV_NAMES[service]}), so it is read-only here. To change it, edit that file and restart the app, or save a value below to override it for this app.</Banner>
);

/** Save / clear plumbing shared by the cards: busy flag, error text and the "Saved" confirmation. */
function useSaver(api: SecretsApi | null, refresh: () => void) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const run = async (fn: (a: SecretsApi) => Promise<{ ok: boolean; error?: string; applied?: boolean }>, done: string) => {
    if (!api) return false;
    setBusy(true); setErr(null); setOk(null);
    try {
      const r = await fn(api);
      if (!r.ok) { setErr("Could not save these settings. Check the value and try again."); return false; }
      setOk(r.applied === false ? `${done} It takes effect after the app restarts.` : done);
      clearTimeout(timer.current); timer.current = setTimeout(() => setOk(null), 4000);
      refresh();
      return true;
    } catch { setErr("Could not save these settings. Check the value and try again."); return false; }
    finally { setBusy(false); }
  };
  return { busy, err, ok, setErr, setOk, run };
}

const Feedback = ({ s, dirty }: { s: { err: string | null; ok: string | null }; dirty?: boolean }) => (
  <>
    {s.err && <Banner tone="error">{s.err}</Banner>}
    {s.ok && <p className="set-saved" role="status"><CheckCircleIcon size={14} /> {s.ok}</p>}
    {!s.err && !s.ok && dirty && <p className="set-dirty" role="status">Unsaved changes</p>}
  </>
);

/** A secret input: write-only. Typed text is held in memory only until it is saved. */
function AiMagicCard({ d }: { d: Data }) {
  const conn = d.conns.data?.find((c) => c.id === "aimagic");
  const stored = d.sec?.services.aimagic;
  const auth = useMemo(() => getAuthApi(), []);
  const managedSession = typeof window !== "undefined" && (window as Window & { coatcard?: { managedSession?: boolean } }).coatcard?.managedSession === true;
  const t = useTester("aimagic");
  const saver = useSaver(d.api, d.refresh);

  const [session, setSession] = useState<AuthSession | null>(null);
  const [quota, setQuota] = useState<AiMagicQuota | null>(null);
  const authGeneration = useRef(0);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [models, setModels] = useState(""), [live, setLive] = useState(""), [decision, setDecision] = useState("");
  const modelBaseline = useRef({ models: "", live: "", decision: "" });
  const loaded = useRef(false);
  const [voiceTransport, setVoiceTransport] = useState<VoiceTransport | null>(() => {
    try { return typeof window === "undefined" ? "direct" : readVoiceTransport(window.localStorage); }
    catch { return null; }
  });
  const voiceSetupRevision = useRef(0);
  const selectVoiceTransport = (mode: VoiceTransport) => {
    try {
      window.localStorage.setItem(VOICE_TRANSPORT_KEY, mode);
      voiceSetupRevision.current++;
      setVoiceSetup(null);
      setVoiceTransport(mode);
      setAuthMsg(null);
    } catch { setAuthMsg({ tone: "error", text: VOICE_PREFERENCE_UNAVAILABLE }); }
  };
  const [voiceSetup, setVoiceSetup] = useState<{ available: boolean; enrolled: boolean; enrollment?: "not_enrolled" | "enrolled" | "revoked" | "unavailable" } | null>(null);
  const refreshVoiceSetup = useCallback(async () => {
    if (!auth?.liveStatus || voiceTransport !== "native") return;
    const request = ++voiceSetupRevision.current;
    const authRequest = authGeneration.current;
    try {
      const status = await auth.liveStatus();
      if (request === voiceSetupRevision.current && authRequest === authGeneration.current) setVoiceSetup(status);
    } catch {
      if (request === voiceSetupRevision.current && authRequest === authGeneration.current) setVoiceSetup({ available: false, enrolled: false });
    }
  }, [auth, voiceTransport]);

  useEffect(() => {
    if (session?.authenticated && voiceTransport === "native") void refreshVoiceSetup();
    else setVoiceSetup(null);
    return () => { voiceSetupRevision.current++; };
  }, [session?.authenticated, session?.email, voiceTransport, refreshVoiceSetup]);

  const enableLive = async () => {
    if (!auth?.liveEnroll || authBusy || !voiceSetup?.available || voiceSetup.enrolled) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const result = await auth.liveEnroll();
      if (result.cancelled) return;
      setAuthMsg(result.ok ? { tone: "ok", text: "This device is enrolled for AiMagic Live." }
        : { tone: "error", text: result.error || "Could not enable AiMagic Live. Try again." });
      await refreshVoiceSetup();
    } catch {
      setAuthMsg({ tone: "error", text: "Could not enable AiMagic Live. Try again." });
    } finally { setAuthBusy(false); }
  };

  const refreshAuth = useCallback(async () => {
    if (!auth) return;
    const request = ++authGeneration.current;
    try {
      const s = await auth.status();
      if (request !== authGeneration.current) return;
      setSession(s);
      setQuota(s.quota);
      if (s.email) setEmail(current => current || s.email || "");
    } catch { /* ignore */ }
  }, [auth]);

  useEffect(() => {
    void refreshAuth();
    if (!auth) return;
    const unsubscribe = auth.onSessionChanged((s) => {
      authGeneration.current++;
      setSession(s);
      setQuota(s.quota);
      d.refresh();
    });
    return () => { authGeneration.current++; unsubscribe(); };
  }, [auth, refreshAuth, d.refresh]);

  useEffect(() => {
    if (!stored || loaded.current) return;
    loaded.current = true;
    const initial = { models: stored.models.join(", "), live: stored.liveModels.join(", "), decision: stored.decisionModel ?? "" };
    modelBaseline.current = initial;
    setModels(initial.models); setLive(initial.live); setDecision(initial.decision);
  }, [stored]);

  const sendOtp = async (e: FormEvent) => {
    e.preventDefault();
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const r = await auth.requestOtp({ email: email.trim() });
      if (!r.ok) { setAuthMsg({ tone: "error", text: r.error || "Could not send code." }); return; }
      setOtpSent(true);
      setAuthMsg({ tone: "ok", text: r.message || "Code sent. Check your email." });
    } finally { setAuthBusy(false); }
  };

  const verifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const request = authGeneration.current;
      const r = await auth.verifyOtp({ email: email.trim(), otp: otp.trim() });
      if (request !== authGeneration.current) return;
      if (!r.ok) { setAuthMsg({ tone: "error", text: r.error || "Invalid code." }); return; }
      setOtp(""); setOtpSent(false);
      if (r.session) { setSession(r.session); setQuota(r.session.quota); }
      setAuthMsg({ tone: "ok", text: "Signed in to AiMagic." });
      d.refresh();
    } finally { setAuthBusy(false); }
  };

  const logout = async () => {
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const request = authGeneration.current;
      const r = await auth.logout();
      if (request !== authGeneration.current) return;
      if (!r.ok) {
        setAuthMsg({ tone: "error", text: r.error || "Could not sign out. Try again." });
        return;
      }
      if (r.session) { setSession(r.session); setQuota(null); }
      setAuthMsg({ tone: "ok", text: r.warning || "Signed out." });
      d.refresh();
    } finally { setAuthBusy(false); }
  };

  const refreshQuota = async () => {
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const request = authGeneration.current;
      const r = await auth.quota();
      if (request !== authGeneration.current) return;
      if (r.ok && r.quota) setQuota(r.quota);
      else if (r.error) setAuthMsg({ tone: "error", text: r.error });
    } finally { setAuthBusy(false); }
  };

  const saveModels = async (e: FormEvent) => {
    e.preventDefault();
    const m = validateModels(models), l = validateModels(live, "Live models"), dm = validateDecisionModel(decision);
    const bad = [m, l, dm].find((x) => !x.ok);
    if (bad && !bad.ok) { saver.setErr(bad.error); return; }
    if (await saver.run((a) => a.set({ service: "aimagic", fields: { models: m.ok ? m.fields.list : null, liveModels: l.ok ? l.fields.list : null, decisionModel: dm.ok ? dm.fields.value : null } }), "Model settings saved.")) {
      modelBaseline.current = { models, live, decision };
    }
  };

  const signedIn = session?.authenticated ?? !!conn?.configured;
  const displayEmail = session?.email ?? conn?.user ?? stored?.email ?? null;
  const pct = quota && quota.limit && quota.limit > 0 ? Math.min(100, Math.round((quota.used_today / quota.limit) * 100)) : 0;
  const envModels = d.info.data;
  const modelsDirty = hasUnsavedChanges({ models, live, decision }, modelBaseline.current);

  return (
    <Card id="aimagic" icon={<PlugIcon size={18} />} title="AiMagic Account" conn={conn}
      actions={
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn small" disabled={t.busy !== null || !signedIn} onClick={() => void t.run()}>{t.busy === "all" ? "Testing..." : "Test"}</button>
          {auth && signedIn && <button type="button" className="btn small" disabled={authBusy} onClick={() => void logout()}>Log out</button>}
        </div>
      }>
      <LastTest r={t.res.all} />
      {authMsg && <Banner tone={authMsg.tone === "error" ? "error" : "info"}>{authMsg.text}</Banner>}

      {signedIn ? (
        <div style={{ display: "grid", gap: 10, paddingTop: 6 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <span className="small">
              Signed in as <strong>{displayEmail || "AiMagic user"}</strong>
              {quota?.plan && <> · <code className="md-code">{quota.plan}</code> plan</>}
            </span>
            {auth && (
              <button type="button" className="btn quiet small" disabled={authBusy} onClick={() => void refreshQuota()}>
                <RefreshIcon size={13} /> Refresh quota
              </button>
            )}
          </div>
          {auth?.liveStatus && <fieldset>
            <legend>Voice transport for new sessions</legend>
            <label><input type="radio" name="voice-transport" checked={voiceTransport === "direct"} onChange={() => selectVoiceTransport("direct")} /> Direct Gemini (existing configured key)</label>
            <label><input type="radio" name="voice-transport" checked={voiceTransport === "native"} onChange={() => selectVoiceTransport("native")} /> AiMagic Live (requires device enrollment)</label>
            <p className="small muted">AiMagic Live never falls back to Direct Gemini. Restart voice after changing this choice.</p>
            {voiceTransport === null && <p role="alert">{VOICE_PREFERENCE_UNAVAILABLE}</p>}
          </fieldset>}
          {voiceTransport === "native" && voiceSetup?.available && !voiceSetup.enrolled && (
            <button type="button" className="btn small" disabled={authBusy} onClick={() => void enableLive()}>Enable Live Voice</button>
          )}
          {voiceTransport === "native" && voiceSetup && <span className="small muted">{voiceSetup.enrollment === "revoked"
            ? "Live Voice enrollment was revoked. Text Chat remains available."
            : voiceSetup.available
              ? voiceSetup.enrolled ? "Live Voice is enrolled on this device." : "Live Voice requires one-time device enrollment."
              : "Live Voice enrollment could not be verified. Text Chat remains available."}</span>}
          {quota && (
            <div style={{ display: "grid", gap: 5 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, opacity: 0.85 }}>
                <span>
                  Daily requests: <strong>{quota.used_today}</strong>
                  {quota.limit !== null ? ` / ${quota.limit} (${quota.remaining ?? 0} remaining)` : " (unlimited)"}
                </span>
                {quota.reset_in_seconds ? <span>Resets in {formatResetTime(quota.reset_in_seconds)}</span> : null}
              </div>
              {quota.limit !== null && quota.limit > 0 && (
                <div style={{ height: 6, borderRadius: 99, background: "var(--border-soft)", overflow: "hidden" }}>
                  <div style={{ width: `${pct}%`, height: "100%", background: pct >= 90 ? "var(--bad)" : pct >= 75 ? "var(--warn)" : "var(--accent)", transition: "width 200ms ease" }} />
                </div>
              )}
            </div>
          )}
        </div>
      ) : auth ? (
        <form className="set-form" onSubmit={(e) => void (otpSent ? verifyOtp(e) : sendOtp(e))} style={{ paddingTop: 8 }}>
          <p className="set-hint">Sign in with your AiMagic email. No API keys are needed. To link Gmail, GitHub, Notion, or other supported apps, use Connected Apps.</p>
          <Row label="Email" htmlFor="am-email">
            <Input id="am-email" className="field" type="email" value={email} disabled={authBusy} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
          </Row>
          {otpSent && (
            <Row label="6-digit code" htmlFor="am-otp">
              <Input id="am-otp" className="field" type="text" inputMode="numeric" maxLength={6} value={otp} disabled={authBusy} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="000000" />
            </Row>
          )}
          <div className="set-actions">
            <button type="submit" className="btn primary small" disabled={authBusy || !email.trim() || (otpSent && otp.length !== 6)}>
              {authBusy ? "Please wait..." : otpSent ? "Verify & Sign in" : "Send code"}
            </button>
            {otpSent && <button type="button" className="btn small" disabled={authBusy} onClick={(e) => void sendOtp(e)}>Resend</button>}
          </div>
        </form>
      ) : (
        <Banner tone="info">Open the desktop app and sign in to AiMagic to use Chat and connect apps.</Banner>
      )}

      {d.canEdit && !managedSession && (
        <details className="set-conn-disclosure" style={{ marginTop: 10 }}>
          <summary>
            <span>Advanced model overrides</span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="set-conn-disclosure-body">
            <p className="set-hint">Leave blank to let AiMagic Backend pick the healthiest model automatically.</p>
            <form className="set-form" onSubmit={(e) => void saveModels(e)} aria-label="AiMagic models">
              <Row label="Models" htmlFor="am-models" hint={`Optional comma-separated model names. Default: backend auto-routing${envModels?.models?.length ? ` (${envModels.models.join(", ")})` : ""}.`}><Input id="am-models" className="field" value={models} onChange={(e) => { saver.setErr(null); saver.setOk(null); setModels(e.target.value); }} placeholder="Leave empty for auto" /></Row>
              <Row label="Decision model" htmlFor="am-dec" hint="Optional fast model for decision tool calls."><Input id="am-dec" className="field" value={decision} onChange={(e) => { saver.setErr(null); saver.setOk(null); setDecision(e.target.value); }} placeholder="Leave empty for auto" /></Row>
              <div className="set-actions"><button type="submit" className="btn small" disabled={saver.busy}>Save models</button></div>
            </form>
            <Feedback s={saver} dirty={modelsDirty} />
          </div>
        </details>
      )}
    </Card>
  );
}

/* ---------------- Mail ---------------- */

export function ConnectionsSection() {
  const d = useConnectionsData();
  return <>
    <ComposioSection />
    <RequestStatus r={d.conns} what="AiMagic account" />
    {d.conns.data && <AiMagicCard d={d} />}
  </>;
}
