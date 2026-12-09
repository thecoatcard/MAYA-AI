import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  appendSuggestion, buildFeedback, canRevise, DEFAULT_SCOPE, FORMATS, isHex, normalizeHex, patchSummary, SCOPES, SUGGESTIONS, THEMES,
  type DesignPatch, type EmailFormat, type EmailTheme, type Feedback, type ReviseScope,
} from "../lib/emailRevise.js";
import { Button, Tag } from "../ui/index.js";
import { Glide } from "./Motion.js";
import { gsap, prefersReducedMotion, useGSAP } from "../lib/motion.js";

interface Props {
  /** Arg keys the backend lets the user patch. Design controls only show for keys listed here. */
  editable: string[];
  patch: DesignPatch;
  baseline: DesignPatch;
  designError: string | null;
  onDesign: (change: { format?: EmailFormat; theme?: EmailTheme; accent?: string | undefined }, debounce?: boolean) => void;
  onResetDesign: () => void;
  onRevise: (f: Feedback) => Promise<void>;
}

/** "Revise" panel: instant design switching plus a prompt box that asks the AI to regenerate. */
export function EmailRevisePanel({ editable, patch, baseline, designError, onDesign, onResetDesign, onRevise }: Props) {
  const uid = useId();
  const canFormat = editable.includes("format"), canTheme = editable.includes("theme"), canAccent = editable.includes("accent");
  const design = canFormat || canTheme || canAccent;
  const format = patch.format ?? baseline.format, theme = patch.theme ?? baseline.theme;
  const accent = patch.accent ?? baseline.accent;
  const [hex, setHex] = useState(accent ?? "");
  useEffect(() => { setHex(patch.accent ?? baseline.accent ?? ""); }, [patch.accent, baseline.accent]);
  const hexBad = hex.trim() !== "" && !isHex(hex.trim().startsWith("#") ? hex.trim() : "#" + hex.trim());

  const [text, setText] = useState("");
  const [scope, setScope] = useState<ReviseScope>(DEFAULT_SCOPE);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Theme swatch pop: the newly selected swatch springs from small to full size.
  const prevTheme = useRef(theme);
  useGSAP(() => {
    if (prevTheme.current === theme) return;
    prevTheme.current = theme;
    if (prefersReducedMotion()) return;
    gsap.fromTo(".rv-chip.on .rv-dot", { scale: 0.3 }, { scale: 1, duration: 0.55, ease: "elastic.out(1, 0.45)", clearProps: "scaleX,scaleY" });
    gsap.fromTo(".rv-chip.on", { scale: 0.94 }, { scale: 1, duration: 0.4, ease: "back.out(2)", clearProps: "scaleX,scaleY" });
  }, { scope: root, dependencies: [theme] });
  useEffect(() => { area.current?.focus(); }, []);

  const submit = async () => {
    const f = buildFeedback(text, scope);
    if (!f || !canRevise(text, sending)) return;
    setSending(true); setError(null);
    try { await onRevise(f); }
    catch (e: any) { setError(String(e?.message ?? e)); setSending(false); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
  };
  const commitHex = (v: string) => { const h = normalizeHex(v); if (h) onDesign({ accent: h }); };
  const summary = patchSummary(patch);
  const hasPending = summary !== "";

  return (
    <div className="revise" ref={root} role="group" aria-label="Revise email">
      {design && (
        <div className="rv-section" role="group" aria-labelledby={uid + "-d"}>
          <div className="rv-title" id={uid + "-d"}>Design <span>applies instantly, no AI</span></div>
          {canFormat && (
            <div className="rv-row"><span className="rv-k">Format</span>
              <div className="seg" role="group" aria-label="Email format"><Glide />
                {FORMATS.map((f) => <button key={f.id} type="button" className={format === f.id ? "on" : ""} aria-pressed={format === f.id} onClick={() => onDesign({ format: f.id })}>{f.label}</button>)}
              </div>
            </div>)}
          {canTheme && (
            <div className="rv-row"><span className="rv-k">Theme</span>
              <div className="rv-chips" role="group" aria-label="Email theme">
                {THEMES.map((t) => (
                  <button key={t.id} type="button" className={`rv-chip${theme === t.id ? " on" : ""}`} aria-pressed={theme === t.id} onClick={() => onDesign({ theme: t.id })}>
                    <i className="rv-dot" style={{ background: t.color }} aria-hidden="true" />{t.label}
                  </button>))}
              </div>
            </div>)}
          {canAccent && (
            <div className="rv-row"><span className="rv-k">Accent</span>
              <div className="rv-accent">
                <input type="color" aria-label="Accent color" value={accent && isHex(accent) ? accent : "#4f46e5"} onChange={(e) => onDesign({ accent: e.target.value }, true)} />
                <input type="text" className="rv-hex" aria-label="Accent hex color" aria-invalid={hexBad} aria-describedby={hexBad ? uid + "-hx" : undefined} placeholder="#rrggbb" maxLength={7} spellCheck={false}
                  value={hex} onChange={(e) => { setHex(e.target.value); const h = normalizeHex(e.target.value); if (h && e.target.value.trim().length >= 7) onDesign({ accent: h }, true); }}
                  onBlur={() => { if (hex.trim() && !hexBad) commitHex(hex); }}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitHex(hex); } }} />
                <button type="button" className="rv-link" disabled={!patch.accent} onClick={() => onDesign({ accent: undefined })}>Reset</button>
                {hexBad && <span className="rv-err" id={uid + "-hx"}>Use #rrggbb</span>}
              </div>
            </div>)}
          {hasPending && (
            <div className="rv-pending" role="status">
              <Tag tone="accent">Changes applied on send: {summary}</Tag>
              <button type="button" className="rv-link" onClick={onResetDesign}>Reset design</button>
            </div>)}
          {designError && <div className="rv-err" role="alert">Could not update the design: {designError}</div>}
        </div>)}

      <div className="rv-section" role="group" aria-labelledby={uid + "-a"}>
        <div className="rv-title" id={uid + "-a"}>Ask the AI to change it <span>regenerates the email, then asks again</span></div>
        <textarea ref={area} className="rv-text" rows={3} maxLength={2000} aria-label="Describe what to change" value={text} disabled={sending}
          placeholder="Make it shorter and friendlier, add a call-to-action button…" onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />
        <div className="rv-chips" role="group" aria-label="Quick suggestions">
          {SUGGESTIONS.map((s) => <button key={s.label} type="button" className="rv-chip" disabled={sending} onClick={() => { setText((t) => appendSuggestion(t, s.text)); area.current?.focus(); }}>{s.label}</button>)}
        </div>
        <div className="rv-foot">
          <div className="seg" role="radiogroup" aria-label="What to change"><Glide />
            {SCOPES.map((s) => <button key={s.id} type="button" role="radio" aria-checked={scope === s.id} className={scope === s.id ? "on" : ""} disabled={sending} onClick={() => setScope(s.id)}>{s.label}</button>)}
          </div>
          <Button variant="primary" size="sm" loading={sending} disabled={!canRevise(text, sending)} onClick={() => void submit()}>{sending ? "Sending…" : "Regenerate"}</Button>
          <span className="int-hint">Ctrl+Enter</span>
        </div>
        {error && (
          <div className="rv-err" role="alert">Could not request the revision: {error}{" "}
            <button type="button" className="rv-link" onClick={() => void submit()} disabled={sending}>Retry</button></div>)}
      </div>
    </div>
  );
}
