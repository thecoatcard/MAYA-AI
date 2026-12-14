import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useEvent, useRequest, useTransport } from "../../hooks/useTransport.js";
import { RequestStatus } from "../../components/PageShell.js";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { AlertIcon, CheckCircleIcon, ChevronDown, MailIcon, PlugIcon, RefreshIcon, SpinnerIcon, TrashIcon } from "../../components/Icons.js";
import { ENV_NAMES, CONN_ID, badgeOf, getSecretsApi, type ConnStatus, type SecretService, type SecretsApi, type SecretsStatus } from "../../lib/secrets.js";
import { formatResetTime, getAuthApi, type AiMagicQuota, type AuthSession } from "../../lib/auth.js";
import { MAIL_DEFAULTS, validateDecisionModel, validateMail, validateModels, validateToken, type MailForm, type MailProvider } from "../../lib/settings/secretsForm.js";
import { fmtClock } from "../../lib/message.js";
import { hasUnsavedChanges } from "./formState.js";
import type { SettingsInfo } from "../../lib/types.js";
import { Banner, Input, Select } from "../../ui/index.js";
import { InstagramSection } from "./InstagramSection.js";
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
function SecretInput({ id, label, value, onChange, saved, placeholder, hint }: { id: string; label: string; value: string; onChange: (v: string) => void; saved?: string; placeholder?: string; hint?: ReactNode }) {
  return (
    <Row label={label} htmlFor={id} hint={hint}>
      <div className="set-secret">
        <Input id={id} className="field" type="password" autoComplete="off" spellCheck={false} value={value} placeholder={saved ? "Saved. Type to replace" : placeholder} onChange={(e) => onChange(e.target.value)} />
        {saved && <span className="set-saved-tag"><CheckCircleIcon size={13} /> Saved</span>}
      </div>
    </Row>
  );
}

/* ---------------- AiMagic Account & Quota ---------------- */

function AiMagicCard({ d }: { d: Data }) {
  const conn = d.conns.data?.find((c) => c.id === "aimagic");
  const stored = d.sec?.services.aimagic;
  const auth = useMemo(() => getAuthApi(), []);
  const t = useTester("aimagic");
  const saver = useSaver(d.api, d.refresh);

  const [session, setSession] = useState<AuthSession | null>(null);
  const [quota, setQuota] = useState<AiMagicQuota | null>(null);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [models, setModels] = useState(""), [live, setLive] = useState(""), [decision, setDecision] = useState("");
  const modelBaseline = useRef({ models: "", live: "", decision: "" });
  const loaded = useRef(false);

  const refreshAuth = useCallback(async () => {
    if (!auth) return;
    try {
      const s = await auth.status();
      setSession(s);
      setQuota(s.quota);
      if (s.email && !email) setEmail(s.email);
    } catch { /* ignore */ }
  }, [auth, email]);

  useEffect(() => {
    void refreshAuth();
    if (!auth) return;
    return auth.onSessionChanged((s) => {
      setSession(s);
      setQuota(s.quota);
      d.refresh();
    });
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
      const r = await auth.verifyOtp({ email: email.trim(), otp: otp.trim() });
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
      const r = await auth.logout();
      if (r.session) { setSession(r.session); setQuota(null); }
      setAuthMsg({ tone: "ok", text: r.warning || "Signed out." });
      d.refresh();
    } finally { setAuthBusy(false); }
  };

  const refreshQuota = async () => {
    if (!auth || authBusy) return;
    setAuthBusy(true); setAuthMsg(null);
    try {
      const r = await auth.quota();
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
          <p className="set-hint">Sign in with your AiMagic email to route all AI models, voice, and embeddings through AiMagic Backend (no Gemini API keys needed).</p>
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
        <EnvNote service="aimagic" />
      )}

      {d.canEdit && (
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

const PROVIDERS: { id: MailProvider; label: string }[] = [{ id: "gmail", label: "Gmail" }, { id: "outlook", label: "Outlook / Microsoft 365" }, { id: "custom", label: "Other (custom server)" }];

function MailCard({ d }: { d: Data }) {
  const conn = d.conns.data?.find((c) => c.id === CONN_ID.mail);
  const stored = d.sec?.services.mail;
  const t = useTester("mail");
  const saver = useSaver(d.api, d.refresh);
  const [f, setF] = useState<MailForm>({ provider: "gmail", user: "", appPassword: "", imapHost: "", imapPort: "993", smtpHost: "", smtpPort: "465" });
  const mailBaseline = useRef({ provider: "gmail" as MailProvider, user: "", imapHost: "", imapPort: "993", smtpHost: "", smtpPort: "465" });
  const [clearing, setClearing] = useState(false);
  const loaded = useRef(false);
  useEffect(() => {
    if (!stored || loaded.current) return;
    loaded.current = true;
    if (stored.configured) {
      const initial = { provider: stored.provider, user: stored.user, imapHost: stored.imapHost ?? "", imapPort: String(stored.imapPort ?? 993), smtpHost: stored.smtpHost ?? "", smtpPort: String(stored.smtpPort ?? 465) };
      mailBaseline.current = initial;
      setF((p) => ({ ...p, ...initial }));
    }
  }, [stored]);
  const set = (p: Partial<MailForm>) => { saver.setErr(null); saver.setOk(null); setF((x) => ({ ...x, ...p })); };
  const def = f.provider === "custom" ? null : MAIL_DEFAULTS[f.provider === "outlook" ? "outlook" : "gmail"];
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const v = validateMail(f, !!stored?.configured);
    if (!v.ok) { saver.setErr(v.error); return; }
    if (await saver.run((a) => a.set({ service: "mail", fields: v.fields as unknown as Record<string, unknown> }), "Saved.")) {
      mailBaseline.current = { provider: f.provider, user: f.user, imapHost: f.imapHost, imapPort: f.imapPort, smtpHost: f.smtpHost, smtpPort: f.smtpPort };
      set({ appPassword: "" });
    }
  };
  const clear = async () => { await saver.run((a) => a.clear({ service: "mail" }), "Mail settings cleared."); setClearing(false); loaded.current = false; set({ appPassword: "", user: "" }); };
  const mailDirty = !!f.appPassword || hasUnsavedChanges({ provider: f.provider, user: f.user, imapHost: f.imapHost, imapPort: f.imapPort, smtpHost: f.smtpHost, smtpPort: f.smtpPort }, mailBaseline.current);
  return (
    <Card id="gmail" icon={<MailIcon size={18} />} title="Mail" conn={conn}
      actions={<button type="button" className="btn small" disabled={t.busy !== null || !conn?.configured} onClick={() => void t.run()}>{t.busy === "all" ? "Testing..." : "Test connection"}</button>}>
      <p className="set-hint">Lets the assistant search and, after you approve it, send email. It signs in with an <b>app password</b>, not your normal password. Testing only logs in and out; nothing is read or sent.</p>
      {conn?.source === "env" && <EnvNote service="mail" />}
      <LastTest r={t.res.all} />
      {d.canEdit && (
        <form className="set-form" onSubmit={(e) => void save(e)} aria-label="Mail settings">
          <Row label="Mailbox provider" htmlFor="mail-provider">
            <Select id="mail-provider" className="field" value={f.provider} onChange={(e) => set({ provider: e.target.value as MailProvider })}>{PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</Select>
          </Row>
          <Row label="Email address" htmlFor="mail-user"><Input id="mail-user" className="field" type="email" autoComplete="off" spellCheck={false} value={f.user} onChange={(e) => set({ user: e.target.value })} placeholder="name@example.com" /></Row>
          <SecretInput id="mail-pw" label="App password" value={f.appPassword} onChange={(v) => set({ appPassword: v })} saved={stored?.configured ? stored.masked : undefined} placeholder="Paste the app password"
            hint={f.provider === "gmail" ? "Google Account > Security > turn on 2-Step Verification > App passwords > create one for Mail. Spaces are fine." : f.provider === "outlook" ? "Microsoft account > Security > Advanced security options > App passwords (needs two-step verification). Work accounts may need an admin to allow it." : "Use the app-specific password your provider issues. A normal password usually does not work with IMAP."} />
          {f.provider !== "gmail" && (
            <div className="set-grid">
              <Row label="IMAP host" htmlFor="mail-ih"><Input id="mail-ih" className="field" disabled={f.provider === "outlook"} value={f.provider === "outlook" ? def!.imapHost : f.imapHost} onChange={(e) => set({ imapHost: e.target.value })} placeholder="imap.example.com" /></Row>
              <Row label="IMAP port" htmlFor="mail-ip"><Input id="mail-ip" className="field narrow" inputMode="numeric" disabled={f.provider === "outlook"} value={f.provider === "outlook" ? String(def!.imapPort) : f.imapPort} onChange={(e) => set({ imapPort: e.target.value })} /></Row>
              <Row label="SMTP host" htmlFor="mail-sh"><Input id="mail-sh" className="field" disabled={f.provider === "outlook"} value={f.provider === "outlook" ? def!.smtpHost : f.smtpHost} onChange={(e) => set({ smtpHost: e.target.value })} placeholder="smtp.example.com" /></Row>
              <Row label="SMTP port" htmlFor="mail-sp" hint={f.provider === "outlook" ? "587 uses STARTTLS." : "465 uses implicit TLS, 587 STARTTLS."}><Input id="mail-sp" className="field narrow" inputMode="numeric" disabled={f.provider === "outlook"} value={f.provider === "outlook" ? String(def!.smtpPort) : f.smtpPort} onChange={(e) => set({ smtpPort: e.target.value })} /></Row>
            </div>
          )}
          <div className="set-actions">
            <button type="submit" className="btn primary small" disabled={saver.busy}>{saver.busy ? "Saving..." : "Save"}</button>
            {stored?.configured && <button type="button" className="btn small danger-ghost" disabled={saver.busy} onClick={() => setClearing(true)}>Clear</button>}
          </div>
          <Feedback s={saver} dirty={mailDirty} />
        </form>
      )}
      {clearing && (
        <ConfirmDialog title="Clear the mail settings?" confirmLabel="Clear" busy={saver.busy} onConfirm={() => void clear()} onCancel={() => setClearing(false)}>
          <p>The saved address, app password and server settings are removed from this app. If a Gmail login exists in your <code className="md-code">.env</code> file it is used again.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

/* ---------------- GitHub / Notion ---------------- */

function TokenCard({ d, service, title, icon, help }: { d: Data; service: "github" | "notion"; title: string; icon: ReactNode; help: ReactNode }) {
  const conn = d.conns.data?.find((c) => c.id === service);
  const stored = d.sec?.services[service];
  const t = useTester(service);
  const saver = useSaver(d.api, d.refresh);
  const [tok, setTok] = useState("");
  const [clearing, setClearing] = useState(false);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const v = validateToken(tok, `${title} token`);
    if (!v.ok) { saver.setErr(v.error); return; }
    if (await saver.run((a) => a.set({ service, fields: v.fields }), "Saved.")) setTok("");
  };
  return (
    <Card id={service} icon={icon} title={title} conn={conn}
      actions={<button type="button" className="btn small" disabled={t.busy !== null || !conn?.configured} onClick={() => void t.run()}>{t.busy === "all" ? "Testing..." : "Test"}</button>}>
      <p className="set-hint">{help}</p>
      {conn?.source === "env" && <EnvNote service={service} />}
      <LastTest r={t.res.all} />
      {d.canEdit && (
        <form className="set-form" onSubmit={(e) => void save(e)} aria-label={`${title} token`}>
          <SecretInput id={`${service}-tok`} label="Access token" value={tok} onChange={(v) => { saver.setErr(null); saver.setOk(null); setTok(v); }} saved={stored?.configured ? stored.masked : undefined} placeholder="Paste the token" />
          <div className="set-actions">
            <button type="submit" className="btn primary small" disabled={saver.busy || !tok.trim()}>{saver.busy ? "Saving..." : "Save"}</button>
            {stored?.configured && <button type="button" className="btn small danger-ghost" disabled={saver.busy} onClick={() => setClearing(true)}>Clear</button>}
          </div>
          <Feedback s={saver} dirty={!!tok.trim()} />
        </form>
      )}
      {clearing && (
        <ConfirmDialog title={`Clear the ${title} token?`} confirmLabel="Clear" busy={saver.busy} onConfirm={() => void saver.run((a) => a.clear({ service }), "Cleared.").then(() => setClearing(false))} onCancel={() => setClearing(false)}>
          <p>The token saved in this app is removed. A value in your <code className="md-code">.env</code> file, if any, is used again.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

/* ---------------- section ---------------- */

export function ConnectionsSection() {
  const d = useConnectionsData();
  const reason = d.sec && !d.sec.available ? d.sec.reason : undefined;
  return (
    <>
      <Group>
        <div className="set-toolbar">
          <p className="set-hint grow">Services the assistant can use. Values you save here are encrypted by the operating system and kept by the app; they are never shown again, only masked.</p>
          <button type="button" className="btn small" onClick={d.refresh}><RefreshIcon size={14} /> Refresh</button>
        </div>
        {!d.api && (
          <Banner tone="info" title="Read-only here.">This window cannot store keys (it is not the desktop app). Add them to the <code className="md-code">.env</code> file next to the app, then restart. The status below comes from that file.</Banner>
        )}
        {d.api && d.sec && !d.sec.available && (
          <Banner tone="info" title="Secure storage is not available.">{reason ?? "Keys cannot be saved on this computer."} Use the <code className="md-code">.env</code> file instead.</Banner>
        )}
        {d.sec?.corrupt && <Banner tone="error" title="The saved keys file could not be read.">Nothing was loaded. Clear a service below to start fresh.</Banner>}
      </Group>
      <InstagramSection />
      <ComposioSection nativeConnections={d.conns.data} mailProvider={d.sec?.services.mail?.provider} />
      <RequestStatus r={d.conns} what="connections" />
      {d.conns.data && (
        <div className="set-conns">
          <AiMagicCard d={d} />
          <MailCard d={d} />
          <TokenCard d={d} service="github" title="GitHub" icon={<PlugIcon size={18} />} help={<>Lets the assistant read repositories and, after you approve it, open issues and pull requests. Create a <b>fine-grained personal access token</b> under GitHub &gt; Settings &gt; Developer settings, limited to the repositories it needs.</>} />
          <TokenCard d={d} service="notion" title="Notion" icon={<PlugIcon size={18} />} help={<>Lets the assistant search and edit pages. Create an <b>internal integration</b> in Notion (Settings &gt; Connections &gt; Develop or manage integrations), copy its token, then share the pages it may use with that integration.</>} />
        </div>
      )}
      {d.conns.data && d.conns.data.length === 0 && <p className="empty-note">No connections reported by the backend.</p>}
      {d.conns.loading && !d.conns.data && <span className="muted small"><SpinnerIcon size={14} className="spin" /> Loading...</span>}
    </>
  );
}
