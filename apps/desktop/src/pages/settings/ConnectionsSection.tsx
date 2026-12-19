import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useEvent, useRequest, useTransport } from "../../hooks/useTransport.js";
import { RequestStatus } from "../../components/PageShell.js";
import { AlertIcon, CheckCircleIcon, ChevronDown, PlugIcon, RefreshIcon } from "../../components/Icons.js";
import { badgeOf, getSecretsApi, type ConnStatus, type SecretService, type SecretsApi, type SecretsStatus } from "../../lib/secrets.js";
import { dailyQuotaMeasured, formatResetTime, getAuthApi, type AiMagicQuota, type AuthSession, type LiveSetupStatus } from "../../lib/auth.js";
import { validateDecisionModel, validateModels } from "../../lib/settings/secretsForm.js";
import { fmtClock } from "../../lib/message.js";
import { hasUnsavedChanges } from "./formState.js";
import type { SettingsInfo } from "../../lib/types.js";
import { Banner, Input } from "../../ui/index.js";
import { Group, Row } from "./ui.js";
import { ComposioSection } from "./ComposioSection.js";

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
  const configRevision = useRef(0);
  const refresh = useCallback(() => { reloadConns(); void loadSec(); }, [reloadConns, loadSec]);
  const onConnectionsChanged = useCallback(() => { configRevision.current++; refresh(); }, [refresh]);
  useEvent("connections.changed", onConnectionsChanged);
  const canEdit = !!api && sec?.available === true;
  return { tp, api, conns, info, sec, canEdit, refresh, configRevision: configRevision.current };
}
type Data = ReturnType<typeof useConnectionsData>;

interface TestResult { ok: boolean; message: string; at: number; scope: string }
function useTester(service: SecretService, scope: string, ready: boolean) {
  const tp = useTransport();
  const [busy, setBusy] = useState<number | "all" | null>(null);
  const [res, setRes] = useState<Record<string, TestResult>>({});
  const revision = useRef(0);
  useEffect(() => { revision.current++; setRes({}); setBusy(null); return () => { revision.current++; }; }, [scope, ready]);
  const run = async (index?: number) => {
    const gen = ++revision.current;
    const k = index === undefined ? "all" : String(index);
    setBusy(index ?? "all");
    try {
      const r = await tp.request<{ ok: boolean; message: string; code?: string }>("connections.test", index === undefined ? { service } : { service, index });
      if (gen === revision.current) setRes((p) => ({ ...p, [k]: { ok: !!r?.ok, message: r?.ok ? "Connection works." : r?.code === "TIMEOUT" ? "Connection timed out. Check your network and retry." : r?.code === "UNAVAILABLE" ? "This connection does not have a test available." : r?.code === "NOT_CONFIGURED" ? "Configure the account before testing it." : "Check the account and connection settings, then retry.", at: Date.now(), scope } }));
    } catch (err) { if (gen === revision.current) setRes((p) => ({ ...p, [k]: { ok: false, message: err instanceof Error && err.name === "TimeoutError" ? "Connection timed out. Check your network and retry." : "The connection test is unavailable. Retry or reopen Settings.", at: Date.now(), scope } })); }
    finally { if (gen === revision.current) setBusy(null); }
  };
  return { busy, res: Object.fromEntries(Object.entries(res).filter(([, result]) => ready && result.scope === scope)), run };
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
        <div className="grow" style={{ minWidth: 0 }}><h3 className="set-conn-title">{title}</h3>{conn?.detail && <div className="muted small" style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{conn.detail}</div>}</div>
        <span className={`set-badge ${b.tone}`} data-status={b.tone}>{b.label === "Connected" ? "Configured" : b.label}</span>
        {actions}
      </header>
      {children}
    </section>
  );
}

const AppSignInNote = () => (
  <Banner tone="info">Open the desktop app and sign in to AiMagic to use Chat and connect apps.</Banner>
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
export type ModelDraft = { models?: string; decision?: string };
export type ModelDraftSlot = { current: ModelDraft };

function AiMagicCard({ d, modelDraft, voiceOnly = false }: { d: Data; modelDraft?: ModelDraftSlot; voiceOnly?: boolean }) {
  const conn = d.conns.data?.find((c) => c.id === "aimagic");
  const stored = d.sec?.services.aimagic;
  const auth = useMemo(() => getAuthApi(), []);
  const managedSession = typeof window !== "undefined" && (window as Window & { coatcard?: { managedSession?: boolean } }).coatcard?.managedSession === true;
  const saver = useSaver(d.api, d.refresh);

  const [session, setSession] = useState<AuthSession | null>(null);
  const [quota, setQuota] = useState<AiMagicQuota | null>(null);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [issuedEmail, setIssuedEmail] = useState("");
  const otpSent = !!issuedEmail;
  const [retryAt, setRetryAt] = useState(0);
  const [statusState, setStatusState] = useState<"loading" | "ready" | "failed">("loading");
  const [quotaStale, setQuotaStale] = useState(false);
  const [quotaChecking, setQuotaChecking] = useState(false);
  const quotaRequest = useRef(0);
  const authRevision = useRef(0);
  const scope = useRef("");
  const [testEpoch, setTestEpoch] = useState(0);
  const t = useTester("aimagic", JSON.stringify([session?.baseUrl, session?.email, conn?.configured, conn?.source, stored?.updatedAt, stored?.models, stored?.decisionModel, d.configRevision, testEpoch]), session?.authenticated === true);

  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);
  const [authBusy, setAuthBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [models, setModels] = useState(() => modelDraft?.current.models ?? ""), [decision, setDecision] = useState(() => modelDraft?.current.decision ?? "");
  const modelBaseline = useRef({ models: "", decision: "" });
  const loaded = useRef(false);
  const voiceScope = statusState === "ready" && session?.authenticated && session.sidecarSync !== "pending" ? JSON.stringify([session.baseUrl, session.email, testEpoch]) : "";
  const voiceGeneration = useRef(0);
  const [voiceState, setVoiceState] = useState<{ key: string; result: LiveSetupStatus } | null>(null);
  const [voicePending, setVoicePending] = useState("");
  const [voiceMessage, setVoiceMessage] = useState<{ key: string; ok: boolean; text: string } | null>(null);
  const voiceSetup = voiceState?.key === voiceScope ? voiceState.result : null;
  const canEnableVoice = !!voiceSetup && !voiceSetup.enrolled && (voiceSetup.available || voiceSetup.canReenroll === true || voiceSetup.canRecover === true);
  const refreshVoiceSetup = useCallback(async () => {
    if (!auth?.liveStatus || !voiceScope) return;
    const gen = ++voiceGeneration.current;
    const authGen = authRevision.current;
    let result: LiveSetupStatus;
    try { result = await auth.liveStatus(); }
    catch { result = { available: false, enrolled: false, reason: "check-failed" }; }
    if (gen === voiceGeneration.current && authGen === authRevision.current) setVoiceState({ key: voiceScope, result });
  }, [auth, voiceScope]);

  useEffect(() => {
    setVoicePending("");
    setVoiceMessage(null);
    void refreshVoiceSetup();
    return () => { voiceGeneration.current++; };
  }, [refreshVoiceSetup]);

  const enableLive = async () => {
    if (!auth?.liveEnroll || !voiceScope || authBusy || voicePending === voiceScope || !canEnableVoice) return;
    const gen = voiceGeneration.current;
    const authGen = authRevision.current;
    const current = () => gen === voiceGeneration.current && authGen === authRevision.current;
    setVoicePending(voiceScope);
    setVoiceMessage(null);
    try {
      const result = await auth.liveEnroll();
      if (!current() || result.cancelled) return;
      setVoiceMessage({ key: voiceScope, ok: result.ok, text: result.ok ? "This device is enrolled for AiMagic Live." : result.error || "Could not enable AiMagic Live. Check setup status before trying again." });
      setVoicePending("");
      await refreshVoiceSetup();
    } catch {
      if (current()) setVoiceMessage({ key: voiceScope, ok: false, text: "Could not confirm enrollment. AiMagic may have enrolled this device. Check your AiMagic devices before trying again." });
    } finally { if (current()) setVoicePending(""); }
  };

  const acceptSession = useCallback((s: AuthSession) => {
    const nextScope = s.authenticated ? JSON.stringify([s.baseUrl, s.email, s.quotaScope ?? null]) : "";
    const same = scope.current === nextScope;
    scope.current = nextScope;
    setSession(s);
    setStatusState("ready");
    if (s.quota || !nextScope || !same) setQuota(s.quota);
    setQuotaStale(s.authenticated && !s.quota);
    setQuotaChecking(false);
    if (s.email) setEmail((value) => value || s.email || "");
  }, []);

  const refreshAuth = useCallback(async () => {
    if (!auth) { setStatusState("failed"); return; }
    const gen = ++authRevision.current;
    setStatusState("loading");
    try {
      const s = await auth.status();
      if (gen === authRevision.current) acceptSession(s);
    } catch {
      if (gen === authRevision.current) setStatusState("failed");
    }
  }, [auth, acceptSession]);

  const refreshConnections = useRef(d.refresh);
  refreshConnections.current = d.refresh;
  useEffect(() => {
    const unsubscribe = auth?.onSessionChanged((s) => {
      authRevision.current++;
      setTestEpoch((x) => x + 1);
      acceptSession(s);
      refreshConnections.current();
    });
    void refreshAuth();
    return () => { authRevision.current++; unsubscribe?.(); };
  }, [auth, refreshAuth, acceptSession]);

  useEffect(() => {
    if (!stored || loaded.current) return;
    loaded.current = true;
    const initial = { models: stored.models.join(", "), decision: stored.decisionModel ?? "" };
    modelBaseline.current = initial;
    setModels(modelDraft?.current.models ?? initial.models);
    setDecision(modelDraft?.current.decision ?? initial.decision);
  }, [stored, modelDraft]);

  const sendOtp = async (e: FormEvent) => {
    e.preventDefault();
    if (!auth || authBusy || retryAt > Date.now()) return;
    const target = issuedEmail || email.trim();
    setAuthBusy(true); setAuthMsg(null);
    try {
      const r = await auth.requestOtp({ email: target });
      if (!r.ok) { if (r.retryAt && r.retryAt > Date.now()) setRetryAt(r.retryAt); setAuthMsg({ tone: "error", text: r.error || "Could not send code." }); return; }
      setIssuedEmail(target);
      setAuthMsg({ tone: "ok", text: r.message || "Code sent. Check your email." });
    } catch { setAuthMsg({ tone: "error", text: "Could not confirm the code request. Check your inbox before trying again." }); } finally { setAuthBusy(false); }
  };

  const verifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      if (!issuedEmail || otp.length !== 6) return;
      const gen = ++authRevision.current;
      const r = await auth.verifyOtp({ email: issuedEmail, otp: otp.trim() });
      if (!r.ok) { setAuthMsg({ tone: "error", text: r.error || "Invalid code." }); return; }
      setOtp(""); setIssuedEmail("");
      if (r.session && gen === authRevision.current) acceptSession(r.session);
      setAuthMsg({ tone: "ok", text: r.message || "Signed in to AiMagic." });
      d.refresh();
    } catch { setAuthMsg({ tone: "error", text: "Could not confirm sign-in. Check session status before trying again." }); } finally { setAuthBusy(false); }
  };

  const logout = async () => {
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const gen = ++authRevision.current;
      const r = await auth.logout();
      if (!r.ok) {
        setAuthMsg({ tone: "error", text: r.error || "Could not sign out. Try again." });
        return;
      }
      if (r.session && gen === authRevision.current) acceptSession(r.session);
      setAuthMsg({ tone: "ok", text: r.warning || "Signed out." });
      d.refresh();
    } finally { setAuthBusy(false); }
  };

  const quotaKey = !voiceOnly && statusState === "ready" && session?.authenticated && session.sidecarSync !== "pending" ? session.quotaScope : undefined;
  const refreshQuota = useCallback(async () => {
    if (!auth || !quotaKey) return;
    const request = ++quotaRequest.current;
    const gen = authRevision.current;
    const current = () => request === quotaRequest.current && gen === authRevision.current;
    setQuotaChecking(true);
    try {
      const r = await auth.quota(quotaKey);
      if (!current()) return;
      if (r.ok && r.quota) { setQuota(r.quota); setQuotaStale(false); }
      else setQuotaStale(true);
    } catch {
      if (current()) setQuotaStale(true);
    } finally { if (current()) setQuotaChecking(false); }
  }, [auth, quotaKey]);

  useEffect(() => {
    void refreshQuota();
    return () => { quotaRequest.current++; };
  }, [refreshQuota, session]);

  const saveModels = async (e: FormEvent) => {
    e.preventDefault();
    const m = validateModels(models), dm = validateDecisionModel(decision);
    const bad = [m, dm].find((x) => !x.ok);
    if (bad && !bad.ok) { saver.setErr(bad.error); return; }
    if (await saver.run((a) => a.set({ service: "aimagic", fields: { models: m.ok ? m.fields.list : null, decisionModel: dm.ok ? dm.fields.value : null } }), "Model settings saved.")) {
      setTestEpoch((x) => x + 1);
      modelBaseline.current = { models, decision };
      if (modelDraft?.current.models === models) delete modelDraft.current.models;
      if (modelDraft?.current.decision === decision) delete modelDraft.current.decision;
    }
  };

  const signedIn = statusState === "ready" && session?.authenticated === true;
  const displayEmail = session?.email ?? conn?.user ?? stored?.email ?? null;
  const quotaMeasured = !!quota && dailyQuotaMeasured(quota, session?.role);
  // Older quota receipts use a full day as a fallback for absent TTL.
  const quotaReset = quota?.usage_measured === undefined && quota?.reset_in_seconds === 86400
    ? null : quota?.reset_in_seconds ?? null;
  const pct = quotaMeasured && quota?.limit && quota.limit > 0 ? Math.min(100, Math.round((quota.used_today / quota.limit) * 100)) : 0;
  const envModels = d.info.data;
  const modelsDirty = hasUnsavedChanges({ models, decision }, modelBaseline.current);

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

      {auth && (statusState === "failed" || statusState === "loading" || session?.verification === "unverified" || session?.sidecarSync === "pending") && <p role="status">{statusState === "loading" ? "Checking sign-in status…" : "Sign-in status could not be verified."} {statusState !== "loading" && <button type="button" className="btn small" onClick={() => void refreshAuth()}>Retry session status</button>}</p>}
          <section aria-label="Live Voice setup" style={{ display: "grid", gap: 8, justifyItems: "start" }}>
          <strong>Live Voice setup</strong>
          <p className="small muted">Voice is enabled separately for each account and device. Enabling it requires your confirmation and may sign out another Coatcard installation.</p>
          {!auth?.liveStatus ? <p role="status" className="small muted">Live Voice setup requires the Coatcard desktop app with its native voice bridge. If you are running the desktop app, restart it to load the updated bridge.</p>
            : statusState === "loading" ? <p role="status" className="small muted">Checking your AiMagic sign-in before checking Live Voice.</p>
            : statusState === "failed" || session?.verification === "unverified" ? <p role="status" className="small muted">Your AiMagic session could not be verified. Check your connection, then retry the session check.</p>
            : session?.sidecarSync === "pending" ? <p role="status" className="small muted">Waiting for the local AiMagic connection to sync. Retry the session check before enabling voice.</p>
            : !signedIn ? <p role="status" className="small muted">Sign in to AiMagic before enabling Live Voice on this device.</p>
            : !voiceSetup ? <p role="status" className="small muted">Checking this account and device for Live Voice.</p> : null}
          {voiceScope && auth?.liveEnroll && canEnableVoice && voiceSetup && (
            <button type="button" className="btn small" disabled={authBusy || voicePending === voiceScope} onClick={() => void enableLive()}>{(voiceSetup.reason === "revoked" || voiceSetup.enrollment === "revoked") ? "Review and re-enroll Live Voice" : voiceSetup.canRecover ? "Review Live Voice recovery" : "Enable Live Voice"}</button>
          )}
          {voiceScope && voiceSetup && <span role="status" className="small muted">{
            voiceSetup.reason === "sign-in" ? "Sign in to AiMagic again before enabling Live Voice."
            : voiceSetup.reason === "storage" ? "Restore your system's secure credential storage, then check Live Voice again."
            : voiceSetup.reason === "storage-unreadable" ? "Your saved Live Voice enrollment could not be read. It was not changed. Restore access to secure credential storage and check again. If it still fails, review your device in AiMagic or contact support before replacing any saved data."
            : voiceSetup.reason === "renewal-unknown" ? "Live Voice renewal was not confirmed. Review recovery to request a new enrollment; the old renewal will not be retried."
            : voiceSetup.reason === "renewal-expired" ? "Live Voice renewal has expired. Review recovery to enroll this device again."
            : voiceSetup.reason === "renewal-needed" ? "This device has a saved Live Voice enrollment. Start Live Voice to check and renew it; you don't need to enroll again now."
            : voiceSetup.reason === "account-denied" ? "AiMagic is not allowing Live Voice for this account. Check your account access before trying again."
            : (voiceSetup.reason === "revoked" || voiceSetup.enrollment === "revoked") ? "This device was revoked. Text Chat is still available."
            : voiceSetup.reason === "gateway-unavailable" ? "AiMagic Backend is not allowing Live Voice for this account right now. If you manage the backend, check both Live and Coatcard Live settings, gateway readiness and a Live-capable provider credential."
            : voiceSetup.reason === "check-failed" ? "Could not check availability with AiMagic Backend. Check your connection and try again."
            : !voiceSetup.available ? "Live Voice is unavailable. Text Chat is still available."
            : voiceSetup.enrolled ? "Live Voice is enrolled on this device." : "AiMagic Live is available. Enable it once for this account on this device; server settings alone do not enroll it."}</span>}
          {typeof auth?.liveStatus === "function" && (!voiceSetup || !voiceSetup.available) && (
            <button type="button" className="btn small" disabled={!voiceScope || authBusy || voicePending === voiceScope} onClick={() => void refreshVoiceSetup()}>Check Live Voice setup</button>
          )}
          {voiceScope && voiceMessage?.key === voiceScope && <Banner tone={voiceMessage.ok ? "info" : "error"}>{voiceMessage.text}</Banner>}
          </section>
      {signedIn ? (
        <div style={{ display: "grid", gap: 10, paddingTop: 6 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <span className="small">
              Signed in as <strong>{displayEmail || "AiMagic user"}</strong>
              {quota?.plan && <> · <code className="md-code">{quota.plan}</code> plan</>}
            </span>
            {auth && (
              <button type="button" className="btn quiet small" disabled={authBusy || quotaChecking || !quotaKey} onClick={() => void refreshQuota()}>
                <RefreshIcon size={13} /> Refresh quota
              </button>
            )}
          </div>
          {quotaChecking ? <p role="status">{quota ? "Checking quota. Showing last known quota." : "Checking quota."}</p>
            : quotaStale && <p role="status">{quota ? "Showing last known quota. Refresh quota to retry." : "Quota unavailable."}</p>}
          {quota && (
            <div style={{ display: "grid", gap: 5 }}>
              <p className="small muted">Daily legacy quota covers text and Speak requests. Native Live Voice has separate limits and is not included here.</p>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, opacity: 0.85 }}>
                <span>{quotaMeasured ? <>
                  Legacy requests: <strong>{quota.used_today}</strong>
                  {quota.limit !== null ? ` / ${quota.limit}${quota.remaining === null ? "" : ` (${quota.remaining} remaining)`}` : " (no daily limit)"}
                </> : quota.limit === null ? "No daily request limit. Usage not measured." : "Legacy request usage not measured."}</span>
                {quotaMeasured && quotaReset !== null ? <span>
                  {quotaReset === 0 ? "Reset due at last check" : `At last check: reset in ${formatResetTime(quotaReset)}`}
                </span> : null}
              </div>
              {quotaMeasured && quota.limit !== null && quota.limit > 0 && (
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
            <Input id="am-email" className="field" type="email" value={issuedEmail || email} disabled={authBusy || otpSent} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
          </Row>
          {otpSent && (
            <Row label="6-digit code" htmlFor="am-otp">
              <Input id="am-otp" className="field" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} disabled={authBusy} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="000000" />
            </Row>
          )}
          {retryAt > 0 && <p role="status">You can request another code after {fmtClock(retryAt)}.</p>}
          <div className="set-actions">
            <button type="submit" className="btn primary small" disabled={authBusy || !email.trim() || (!otpSent && retryAt > 0) || (otpSent && otp.length !== 6)}>
              {authBusy ? "Please wait..." : otpSent ? "Verify & Sign in" : "Send code"}
            </button>
            {otpSent && <button type="button" className="btn small" disabled={authBusy} onClick={() => { setIssuedEmail(""); setOtp(""); setAuthMsg(null); }}>Change email</button>}
            {otpSent && <button type="button" className="btn small" disabled={authBusy || retryAt > 0} onClick={(e) => void sendOtp(e)}>Resend</button>}
          </div>
        </form>
      ) : (
        <AppSignInNote />
      )}

      {!voiceOnly && d.api && d.sec?.available === false && !managedSession && <Banner tone="error">{d.sec.reason || "Secure storage is unavailable. Advanced model overrides cannot be edited."} <button type="button" className="btn small" onClick={d.refresh}>Retry secure storage</button></Banner>}
      {!voiceOnly && d.canEdit && !managedSession && (
        <details className="set-conn-disclosure" style={{ marginTop: 10 }}>
          <summary>
            <span>Advanced model overrides</span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="set-conn-disclosure-body">
            <p className="set-hint">Leave blank to let AiMagic Backend pick the healthiest model automatically. The gateway chooses the Live Voice model separately.</p>
            <form className="set-form" onSubmit={(e) => void saveModels(e)} aria-label="AiMagic models">
              <Row label="Models" htmlFor="am-models" hint={`Optional comma-separated model names. Default: backend auto-routing${envModels?.models?.length ? ` (${envModels.models.join(", ")})` : ""}.`}><Input id="am-models" className="field" value={models} onChange={(e) => { saver.setErr(null); saver.setOk(null); if (modelDraft) modelDraft.current.models = e.target.value; setModels(e.target.value); }} placeholder="Leave empty for auto" /></Row>
              <Row label="Decision model" htmlFor="am-dec" hint="Optional fast model for decision tool calls."><Input id="am-dec" className="field" value={decision} onChange={(e) => { saver.setErr(null); saver.setOk(null); if (modelDraft) modelDraft.current.decision = e.target.value; setDecision(e.target.value); }} placeholder="Leave empty for auto" /></Row>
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

export function ConnectionsSection({ modelDraft }: { modelDraft?: ModelDraftSlot } = {}) {
  const d = useConnectionsData();
  return <>
    <RequestStatus r={d.conns} what="AiMagic account" />
    {(d.conns.data || getAuthApi()) && <AiMagicCard d={d} modelDraft={modelDraft} />}
    <ComposioSection />
  </>;
}

/** Independent of Marketplace results and visible even when native setup cannot run. */
export function LiveVoiceSection() {
  const d = useConnectionsData();
  return <AiMagicCard d={d} voiceOnly />;
}
