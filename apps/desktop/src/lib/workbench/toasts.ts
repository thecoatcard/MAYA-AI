/** Pure toast queue: at most MAX_VISIBLE on screen, the rest wait their turn. Timers live in the component. Unit tested. */
export type ToastTone = "info" | "ok" | "warn" | "error";
export interface ToastAction { label: string; run: () => void }
export interface Toast { id: string; text: string; tone: ToastTone; /** auto-dismiss after ms; 0 = stays until dismissed */ ms: number; action?: ToastAction; /** same key replaces the earlier toast instead of stacking */ key?: string }
export interface ToastState { visible: Toast[]; pending: Toast[] }
export const EMPTY_TOASTS: ToastState = { visible: [], pending: [] };
export const MAX_VISIBLE = 3;
export const MAX_PENDING = 20;

/** Errors and toasts with an action stay longer. */
export function toastDuration(tone: ToastTone, hasAction: boolean): number {
  return tone === "error" ? 9000 : hasAction ? 8000 : tone === "warn" ? 6500 : 4500;
}

export type ToastCmd = { type: "push"; toast: Toast } | { type: "dismiss"; id: string } | { type: "clear" };

export function reduceToasts(s: ToastState, c: ToastCmd): ToastState {
  switch (c.type) {
    case "clear": return s.visible.length || s.pending.length ? EMPTY_TOASTS : s;
    case "dismiss": {
      if (s.pending.some((t) => t.id === c.id)) return { ...s, pending: s.pending.filter((t) => t.id !== c.id) };
      if (!s.visible.some((t) => t.id === c.id)) return s;
      const visible = s.visible.filter((t) => t.id !== c.id);
      const room = MAX_VISIBLE - visible.length;
      return { visible: [...visible, ...s.pending.slice(0, room)], pending: s.pending.slice(room) };
    }
    case "push": {
      const t = c.toast;
      if (t.key) {
        const vi = s.visible.findIndex((x) => x.key === t.key);
        if (vi >= 0) return { ...s, visible: s.visible.map((x, i) => (i === vi ? { ...t, id: x.id } : x)) };
        const pi = s.pending.findIndex((x) => x.key === t.key);
        if (pi >= 0) return { ...s, pending: s.pending.map((x, i) => (i === pi ? { ...t, id: x.id } : x)) };
      }
      if (s.visible.length < MAX_VISIBLE) return { ...s, visible: [...s.visible, t] };
      const pending = [...s.pending, t];
      return { ...s, pending: pending.length > MAX_PENDING ? pending.slice(pending.length - MAX_PENDING) : pending };
    }
  }
}
