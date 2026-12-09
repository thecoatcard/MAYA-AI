import { useSyncExternalStore } from "react";
import { EMPTY_TOASTS, reduceToasts, toastDuration, type ToastAction, type ToastState, type ToastTone } from "./toasts.js";
import { EMPTY_NOTES, reduceNotes, type NotesState } from "./notifications.js";
import { prefsStore } from "./prefs.js";

/**
 * App-wide notifications: `notify.push(...)` shows a toast (transient) AND keeps the text in the bell list.
 * Chat-inline notices stay in the chat; they only reach the bell list through `notify.record`.
 */
export interface NotifyState { toasts: ToastState; notes: NotesState }
let seq = 0;
const nextId = (p: string) => `${p}${++seq}`;

export function createNotifier(now: () => number = Date.now) {
  let state: NotifyState = { toasts: EMPTY_TOASTS, notes: EMPTY_NOTES };
  const listeners = new Set<() => void>();
  const set = (next: NotifyState) => { if (next !== state) { state = next; listeners.forEach((l) => l()); } };
  return {
    get: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    /** Toast + bell entry. Returns the toast id. */
    push(o: { text: string; tone?: ToastTone; action?: ToastAction; /** replaces an earlier toast with the same key */ key?: string; ms?: number }): string {
      const tone = o.tone ?? "info";
      // "Show pop-up notifications" off: keep the bell entry, skip the toast (errors always pop up)
      if (!prefsStore.get().notifications && tone !== "error") { this.record(o.text, tone); return ""; }
      const id = nextId("t");
      const toasts = reduceToasts(state.toasts, { type: "push", toast: { id, text: o.text, tone, ms: o.ms ?? toastDuration(tone, !!o.action), action: o.action, key: o.key } });
      const notes = reduceNotes(state.notes, { type: "add", note: { id: nextId("n"), text: o.text, tone, ts: now() } });
      set({ toasts, notes });
      return id;
    },
    /** Bell entry only (no toast): used for notices that are already visible inline in the chat. */
    record(text: string, tone: ToastTone = "info") { set({ ...state, notes: reduceNotes(state.notes, { type: "add", note: { id: nextId("n"), text, tone, ts: now() } }) }); },
    dismiss(id: string) { set({ ...state, toasts: reduceToasts(state.toasts, { type: "dismiss", id }) }); },
    markRead() { set({ ...state, notes: reduceNotes(state.notes, { type: "read" }) }); },
    clearNotes() { set({ ...state, notes: reduceNotes(state.notes, { type: "clear" }) }); },
    removeNote(id: string) { set({ ...state, notes: reduceNotes(state.notes, { type: "remove", id }) }); },
  };
}
export const notify = createNotifier();
export const useNotify = (): NotifyState => useSyncExternalStore(notify.subscribe, notify.get, notify.get);
