import { useCallback, useSyncExternalStore } from "react";

/**
 * Small shared store between the side bar views and the pages (the "selection store"): the side bar says what should be shown
 * (selected task / artifact / memory, extensions tab, section to scroll to) and the page follows. `nonce` makes a repeated request
 * for the same target fire again (clicking an already selected row still scrolls to it).
 */
import { DEFAULT_SETTINGS_SECTION, resolveSection, type SettingsSectionId } from "../settings/nav.js";

export type ExtTab = "skills" | "mcp" | "agents";
export interface Intents {
  task: { id: string; nonce: number } | null;
  artifact: { path: string; preview: boolean; nonce: number } | null;
  memory: { id: string; nonce: number } | null;
  extTab: { tab: ExtTab; nonce: number } | null;
  /** element id the page should scroll into view (memory notes, connection card, settings section) */
  scrollTo: { id: string; nonce: number } | null;
  focusTaskComposer: number;
  /** the Settings section shown by the page (the side bar list and the in-page list both set it) */
  settingsSection: SettingsSectionId;
  /** shared selection: the page shows the selected task / artifact, the side bar highlights it */
  selTask: string | null;
  selArtifact: string | null;
}
export function createIntents() {
  let state: Intents = { task: null, artifact: null, memory: null, extTab: null, scrollTo: null, focusTaskComposer: 0, settingsSection: DEFAULT_SETTINGS_SECTION, selTask: null, selArtifact: null };
  let n = 0, takenFocus = 0;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const patch = (p: Partial<Intents>) => { state = { ...state, ...p }; emit(); };
  return {
    get: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    selectTask(id: string) { patch({ task: { id, nonce: ++n }, selTask: id }); },
    setSelTask(id: string | null) { if (state.selTask !== id) patch({ selTask: id }); },
    setSelArtifact(path: string | null) { if (state.selArtifact !== path || state.artifact) patch({ selArtifact: path, artifact: null }); },
    selectArtifact(path: string, preview = true) { patch({ artifact: { path, preview, nonce: ++n }, selArtifact: path }); },
    selectMemory(id: string) { patch({ memory: { id, nonce: ++n } }); },
    setExtTab(tab: ExtTab) { patch({ extTab: { tab, nonce: ++n } }); },
    scrollTo(id: string) { patch({ scrollTo: { id, nonce: ++n } }); },
    setSettingsSection(id: unknown) { const s = resolveSection(id); if (state.settingsSection !== s) patch({ settingsSection: s }); },
    focusTaskComposer() { patch({ focusTaskComposer: state.focusTaskComposer + 1 }); },
    /** true once per focusTaskComposer() request (the Tasks page may mount after the request was made) */
    takeComposerFocus() { if (state.focusTaskComposer === takenFocus) return false; takenFocus = state.focusTaskComposer; return true; },
  };
}
export const intents = createIntents();
export const useIntents = () => useSyncExternalStore(intents.subscribe, intents.get, intents.get);

/** Data revisions: pages bump a key after they change data so side bar lists re-fetch (and the other way round). */
const revs = new Map<string, number>();
const revListeners = new Set<() => void>();
export const bumpData = (key: string) => { revs.set(key, (revs.get(key) ?? 0) + 1); revListeners.forEach((l) => l()); };
export const dataRev = (key: string) => revs.get(key) ?? 0;
export function useDataRev(key: string): number {
  const sub = useCallback((fn: () => void) => { revListeners.add(fn); return () => { revListeners.delete(fn); }; }, []);
  return useSyncExternalStore(sub, () => dataRev(key), () => 0);
}
