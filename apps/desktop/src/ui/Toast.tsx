import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertIcon, CheckCircleIcon, CloseIcon, InfoIcon, XCircleIcon } from "../components/Icons.js";
import { notify, useNotify } from "../lib/workbench/notify.js";
import type { Toast as ToastModel, ToastTone } from "../lib/workbench/toasts.js";
import { Button, IconButton } from "./Button.js";
import { cx } from "./cx.js";
import { Portal } from "./Portal.js";
import { toastRole } from "./state.js";

const ICON: Record<ToastTone, ReactNode> = { info: <InfoIcon size={14} />, ok: <CheckCircleIcon size={14} />, warn: <AlertIcon size={14} />, error: <XCircleIcon size={14} /> };
const TONE: Record<ToastTone, "info" | "ok" | "warn" | "bad"> = { info: "info", ok: "ok", warn: "warn", error: "bad" };

export interface ToastViewProps { tone: ToastTone; text: ReactNode; action?: { label: string; run: () => void }; onDismiss: () => void; onPause?: () => void; onResume?: () => void; className?: string }
/** One toast: icon (tone colour) + text, optional action and close. role=status, role=alert for errors. */
export function ToastView({ tone, text, action, onDismiss, onPause, onResume, className }: ToastViewProps) {
  return (
    <div role={toastRole(tone)} className={cx("ui-toast", className)} data-tone={TONE[tone]} style={{ boxShadow: "var(--shadow-2)" }} onPointerEnter={onPause} onPointerLeave={onResume} onFocus={onPause} onBlur={onResume}>
      <span className="ui-toast__icon" aria-hidden="true">{ICON[tone]}</span>
      <span className="ui-toast__text">{text}</span>
      {action && <Button variant="link" size="sm" onClick={() => { action.run(); onDismiss(); }}>{action.label}</Button>}
      <IconButton aria-label="Dismiss notification" icon={<CloseIcon size={14} />} size="sm" onClick={onDismiss} />
    </div>
  );
}

/** Auto-dismiss timer that pauses while hovered or focused; ms = 0 never dismisses (errors stay until closed). */
export function useToastTimer(ms: number, onDone: () => void) {
  const [paused, setPaused] = useState(false);
  const left = useRef(ms);
  const done = useRef(onDone); done.current = onDone;
  useEffect(() => {
    if (ms <= 0 || paused) return;
    const start = Date.now();
    const t = setTimeout(() => done.current(), left.current);
    return () => { clearTimeout(t); left.current = Math.max(0, left.current - (Date.now() - start)); };
  }, [ms, paused]);
  return { onPause: () => setPaused(true), onResume: () => setPaused(false) };
}

function Item({ toast }: { toast: ToastModel }) {
  const dismiss = () => notify.dismiss(toast.id);
  const t = useToastTimer(toast.ms, dismiss);
  return <ToastView tone={toast.tone} text={toast.text} action={toast.action} onDismiss={dismiss} {...t} />;
}

/**
 * Toast viewport on the EXISTING store (`notify` / `useNotify`, lib/workbench): bottom right, the store caps it at three, timers pause on hover and
 * focus. Not mounted by the app yet (Toasts.tsx still is); Stage 3 swaps it in.
 */
export function ToastViewport() {
  const { toasts } = useNotify();
  if (!toasts.visible.length) return null;
  return <Portal><div className="ui-toasts" role="region" aria-label="Notifications">{toasts.visible.map((t) => <Item key={t.id} toast={t} />)}</div></Portal>;
}
