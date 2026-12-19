import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, Banner as UiBanner, SearchInput, Switch as UiSwitch, Tag } from "../../ui/index.js";
import type { Chip } from "../../lib/extensions.js";

export const errMsg = (e: unknown) => String((e as { message?: string })?.message ?? e);

/** A small status/scope/warning pill (same look as the task status chips). */
export function ChipEl({ c, icon }: { c: Chip; icon?: ReactNode }) {
  const tone = c.tone === "dim" ? "neutral" : c.tone === "accent" ? "accent" : c.tone;
  return <Tag data-tone={tone} tone={tone} icon={icon} title={c.title}>{c.label}</Tag>;
}
export const Chips = ({ chips }: { chips: Chip[] }) => <>{chips.map((c) => <ChipEl key={c.label} c={c} />)}</>;

/** One-line explanatory banner. */
export function Banner({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warn" }) {
  return <UiBanner tone={tone}>{children}</UiBanner>;
}

/** Accessible on/off switch. */
export function Switch({ on, label, onChange, disabled, title }: { on: boolean; label: string; onChange: () => void; disabled?: boolean; title?: string }) {
  return <UiSwitch checked={on} label={label} title={title} disabled={disabled} onCheckedChange={onChange} />;
}

export function SearchBox({ value, onChange, label, placeholder }: { value: string; onChange: (v: string) => void; label: string; placeholder: string }) {
  return <SearchInput aria-label={label} placeholder={placeholder} value={value} onChange={onChange} />;
}

/** Busy key + error state for async button handlers. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const run = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key); setError(null);
    try { return await fn(); }
    catch (e) { if (alive.current) setError(errMsg(e)); return undefined; }
    finally { if (alive.current) setBusy(null); }
  }, []);
  return { busy, error, setError, run };
}

/** Side panel used for reviews, details and forms. Focus moves to its heading on open; Escape closes it. */
export function Drawer({ title, subtitle, onClose, children, actions, managed, busy }: { title: string; subtitle?: ReactNode; onClose: () => void; children: ReactNode; actions?: ReactNode; managed?: boolean; busy?: boolean }) {
  return <Dialog open title={title} description={subtitle} onClose={onClose} size="lg" footer={actions} busy={busy} className={managed ? "ext-managed-dialog" : "ext-dialog"}>{children}</Dialog>;
}

export const InlineError = ({ message }: { message: string | null }) => (message ? <UiBanner tone="error">{message}</UiBanner> : null);

export function Section({ title, children, hint }: { title: string; children: ReactNode; hint?: ReactNode }) {
  return <section className="ext-sec"><h4>{title}</h4>{hint && <p className="muted small">{hint}</p>}{children}</section>;
}

export const shortHash = (h?: string) => (h ? `${h.slice(0, 12)}…${h.slice(-6)}` : "");
