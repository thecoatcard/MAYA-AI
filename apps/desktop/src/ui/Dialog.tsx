import { useId, useRef, type ReactNode } from "react";
import { CloseIcon } from "../components/Icons.js";
import { Button, IconButton } from "./Button.js";
import { cx } from "./cx.js";
import { useFocusTrap, useInertOutside, useScrollLock } from "./hooks/index.js";
import { Portal } from "./Portal.js";
import { dialogRole } from "./state.js";
import { Banner } from "./Surface.js";

export interface DialogProps {
  open: boolean;
  /** Escape, the Cancel button, the close button and (optionally) the backdrop call this. Ignored while `busy`. */
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** sm 400 (confirm), md 560 (form), lg 720 */
  size?: "sm" | "md" | "lg";
  /** destructive confirmation: role=alertdialog, red confirm button, initial focus on Cancel */
  destructive?: boolean;
  /** action in flight: confirm shows a spinner; Escape, Cancel, close and backdrop are disabled */
  busy?: boolean;
  /** error Banner above the footer; the dialog stays open */
  error?: string | null;
  /** convenience footer: Cancel + Confirm. Pass `footer` for custom actions or `hideFooter`. */
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm?: () => void;
  confirmDisabled?: boolean;
  footer?: ReactNode;
  /** clicking the dim backdrop closes (default: yes unless destructive or busy) */
  backdropDismiss?: boolean;
  className?: string;
}

/**
 * Modal dialog. Portal, scrim without blur, `aria-modal`, title/description wired with aria-labelledby/-describedby, focus trap, Escape,
 * focus returns to the trigger, background inert, page scroll locked. Built so ConfirmDialog (title, children, confirmLabel, danger, busy,
 * onConfirm, onCancel) maps 1:1: `destructive`=danger, `onClose`=onCancel.
 */
export function Dialog(props: DialogProps) { return props.open ? <DialogBody {...props} /> : null; }

function DialogBody({ onClose, title, description, children, size = "md", destructive = false, busy = false, error, confirmLabel = "Confirm", cancelLabel = "Cancel", onConfirm, confirmDisabled, footer, backdropDismiss, className }: DialogProps) {
  const uid = useId().replace(/:/g, "");
  const titleId = `dt${uid}`, descId = `dd${uid}`;
  const scrim = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const cancel = useRef<HTMLButtonElement | null>(null);
  const downOnScrim = useRef(false);
  useScrollLock(true);
  useInertOutside(true, scrim);
  useFocusTrap(box, true, { initialFocus: destructive ? cancel : undefined });
  const dismiss = backdropDismiss ?? (!destructive);
  const close = () => { if (!busy) onClose(); };
  return (
    <Portal>
      <div ref={scrim} className="ui-scrim" onMouseDown={(e) => { downOnScrim.current = e.target === e.currentTarget; }} onClick={(e) => { if (dismiss && downOnScrim.current && e.target === e.currentTarget) close(); }}>
        <div ref={box} role={dialogRole(destructive)} aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descId : undefined} aria-busy={busy ? true : undefined}
          className={cx("ui-dialog", `ui-dialog--${size}`, destructive && "ui-dialog--destructive", className)} style={{ boxShadow: "var(--shadow)" }}
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } }}>
          <header className="ui-dialog__head">
            <h2 id={titleId} className="ui-dialog__title">{title}</h2>
            <IconButton aria-label="Close dialog" icon={<CloseIcon size={16} />} size="sm" disabled={busy} onClick={close} />
          </header>
          <div className="ui-dialog__body">
            {description && <p id={descId} className="ui-dialog__desc">{description}</p>}
            {children}
          </div>
          {error && <Banner tone="error" className="ui-dialog__error">{error}</Banner>}
          {footer !== undefined ? <footer className="ui-dialog__foot">{footer}</footer> : onConfirm ? (
            <footer className="ui-dialog__foot">
              <Button ref={cancel} variant="secondary" disabled={busy} onClick={close}>{cancelLabel}</Button>
              <Button variant={destructive ? "danger" : "primary"} loading={busy} disabled={confirmDisabled} onClick={onConfirm}>{confirmLabel}</Button>
            </footer>
          ) : null}
        </div>
      </div>
    </Portal>
  );
}
