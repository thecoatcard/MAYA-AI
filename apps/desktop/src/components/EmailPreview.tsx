import { useMemo, useState } from "react";
import { buildSrcDoc, frameHeight, frameWidth, IFRAME_SANDBOX, planRender, type EmailPreviewData } from "../lib/emailPreview.js";
import { formatSize } from "../lib/format.js";
import { PaperclipIcon } from "./Icons.js";
import { Tag } from "../ui/index.js";

type Tab = "rendered" | "text" | "source";
const TABS: { id: Tab; label: string }[] = [{ id: "rendered", label: "Rendered" }, { id: "text", label: "Plain text" }, { id: "source", label: "HTML source" }];

/** Mail-client style preview. Untrusted html only ever goes into a script-less, origin-less sandboxed iframe. */
export function EmailPreview({ email, loading = false }: { email: EmailPreviewData; loading?: boolean }) {
  const plan = useMemo(() => planRender(email), [email]);
  const [tab, setTab] = useState<Tab>("rendered");
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
  const [expanded, setExpanded] = useState(false);
  const [dark, setDark] = useState(false);
  const srcDoc = useMemo(() => (plan.canRender ? buildSrcDoc(plan.html) : ""), [plan]);
  const h = frameHeight(expanded);
  const row = (k: string, v?: string) => (v ? <div className="em-row"><span className="em-k">{k}</span><span className="em-v">{v}</span></div> : null);

  return (
    <div className={`em-card${loading ? " loading" : ""}`} aria-busy={loading}>
      <div className="em-head">
        <div className="em-subject">{email.subject || "(no subject)"}</div>
        {row("From", email.from)}{row("To", email.to)}{row("Cc", email.cc)}
        {!!email.attachments?.length && (
          <div className="em-row"><span className="em-k">Files</span>
            <span className="em-chips">{email.attachments.map((a, i) => <Tag className="em-chip" key={i} icon={<PaperclipIcon size={12} />}>{a.name}<i>{formatSize(a.size)}</i></Tag>)}</span>
          </div>)}
      </div>
      <div className="em-bar">
        <div className="seg" role="tablist" aria-label="Email view">
          {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>{t.label}</button>)}
        </div>
        {tab === "rendered" && plan.canRender && (
          <div className="em-tools">
            <div className="seg" aria-label="Frame width">
              <button className={device === "desktop" ? "on" : ""} aria-pressed={device === "desktop"} onClick={() => setDevice("desktop")}>Desktop</button>
              <button className={device === "mobile" ? "on" : ""} aria-pressed={device === "mobile"} onClick={() => setDevice("mobile")}>Mobile</button>
            </div>
            <label className="em-check"><input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} />Simulate dark mode</label>
            <button className="em-link" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>{expanded ? "Collapse" : "Expand"}</button>
          </div>)}
      </div>
      {tab === "rendered" && plan.canRender && (
        <div className="em-stage" style={{ height: h }}>
          <div className="em-paper" style={{ width: frameWidth(device), height: h - 24 }}>
            <iframe title="Email preview" sandbox={IFRAME_SANDBOX} srcDoc={srcDoc} referrerPolicy="no-referrer" loading="lazy"
              className={dark ? "dark" : ""} style={{ width: "100%", height: "100%" }} />
          </div>
        </div>)}
      {tab === "rendered" && !plan.canRender && <pre className="em-text" style={{ maxHeight: h }}>{email.text}</pre>}
      {tab === "text" && <pre className="em-text" style={{ maxHeight: h }}>{email.text}</pre>}
      {tab === "source" && <pre className="em-source" style={{ maxHeight: h }}>{email.html ?? "(no HTML body)"}</pre>}
      {tab === "rendered" && plan.note && <div className="em-note">{plan.note}</div>}
      {tab === "rendered" && plan.remoteImages && <div className="em-note">Remote images may load from the internet.</div>}
      {email.note && <div className="em-note">{email.note}</div>}
    </div>
  );
}
