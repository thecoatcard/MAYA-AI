import { useSyncExternalStore } from "react";

/** Small persisted workbench preferences (per user, global). Nothing sensitive is ever stored here. */
export interface WorkbenchPrefs {
  /** open the bottom panel (without taking focus) when a command or background job starts */
  autoOpenPanel: boolean;
  /** selecting a task in the Tasks side bar / page also shows it in the right panel */
  followTask: boolean;
  /** start on the page that was open last time ("last") or always in Chat ("chat") */
  startPage: "last" | "chat";
  /** show pop-up toasts; when off they still collect in the bell list (errors always pop up) */
  notifications: boolean;
  startupGuideSeen: boolean;
}
export const PREFS_KEY = "coatcard.workbench.prefs";
export const DEFAULT_PREFS: WorkbenchPrefs = { autoOpenPanel: true, followTask: false, startPage: "last", notifications: true, startupGuideSeen: false };

export function parsePrefs(text: string | null): WorkbenchPrefs {
  if (!text) return DEFAULT_PREFS;
  try {
    const j = JSON.parse(text) as Partial<WorkbenchPrefs> | null;
    const b = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
    return {
      autoOpenPanel: b(j?.autoOpenPanel, DEFAULT_PREFS.autoOpenPanel), followTask: b(j?.followTask, DEFAULT_PREFS.followTask),
      startPage: j?.startPage === "chat" ? "chat" : "last", notifications: b(j?.notifications, DEFAULT_PREFS.notifications),
      startupGuideSeen: b(j?.startupGuideSeen, DEFAULT_PREFS.startupGuideSeen),
    };
  } catch { return DEFAULT_PREFS; }
}

function read(): WorkbenchPrefs {
  try { return parsePrefs(typeof localStorage === "undefined" ? null : localStorage.getItem(PREFS_KEY)); } catch { return DEFAULT_PREFS; }
}

let state = read();
const listeners = new Set<() => void>();
export const prefsStore = {
  get: () => state,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  set(patch: Partial<WorkbenchPrefs>) {
    const next = { ...state, ...patch };
    if ((Object.keys(next) as (keyof WorkbenchPrefs)[]).every((k) => next[k] === state[k])) return;
    state = next;
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(state)); } catch { /* storage unavailable: keep in memory */ }
    listeners.forEach((l) => l());
  },
};
export const usePrefs = () => useSyncExternalStore(prefsStore.subscribe, prefsStore.get, () => DEFAULT_PREFS);
