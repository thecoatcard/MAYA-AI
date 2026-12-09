import type { ReactNode } from "react";
import { Dialog } from "../ui/Dialog.js";

/**
 * Small modal confirm, now a thin mapping onto the shared `Dialog` primitive (docs/DESIGN_SYSTEM.md 9.11). Public props are unchanged:
 *   danger -> destructive (role=alertdialog, red confirm button, focus starts on Cancel), onCancel -> onClose, busy -> busy.
 * `Dialog` renders through a Portal at the document root, so the dialog can never be trapped (or clipped) by a workbench zone that uses
 * `contain: layout`. It also traps Tab, closes on Escape (not while busy), makes the background inert and returns focus to the trigger.
 * The scrim click cancels, as before (the safe choice), even for destructive confirmations.
 */
export function ConfirmDialog({ title, children, confirmLabel = "Delete", danger = true, busy = false, onConfirm, onCancel }: {
  title: string; children: ReactNode; confirmLabel?: string; danger?: boolean; busy?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <Dialog open onClose={onCancel} title={title} size="sm" destructive={danger} busy={busy} backdropDismiss confirmLabel={confirmLabel} onConfirm={onConfirm}>
      {children}
    </Dialog>
  );
}
