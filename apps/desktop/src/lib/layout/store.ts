import { LAYOUT_CORRUPT_KEY, LAYOUT_KEY, defaultLayout, parseLayout, type ActivityId, type Density, type Layout, type ZoneId, type ZoneState } from "./schema.js";

export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export interface LayoutStoreOptions {
  /** defaults to window.localStorage when available; null disables persistence */
  storage?: StorageLike | null;
  /** write debounce, ms (default 300) */
  debounceMs?: number;
  key?: string;
}

function defaultStorage(): StorageLike | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

/**
 * External store for the workbench layout. Reads synchronously on creation (first paint is correct), validates with zod,
 * falls back to defaults on corrupt data (keeping the bad blob under `coatcard.layout.corrupt`), and writes back debounced.
 */
export function createLayoutStore(opts: LayoutStoreOptions = {}) {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const key = opts.key ?? LAYOUT_KEY;
  const delay = opts.debounceMs ?? 300;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const load = (): Layout => {
    if (!storage) return defaultLayout();
    let text: string | null = null;
    try { text = storage.getItem(key); } catch { return defaultLayout(); }
    const r = parseLayout(text);
    if (r.ok) return r.layout;
    try { if (text != null) storage.setItem(LAYOUT_CORRUPT_KEY, text.slice(0, 20_000)); } catch { /* storage unavailable or full */ }
    return defaultLayout();
  };

  let state = load();

  const write = () => {
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    try { storage?.setItem(key, JSON.stringify(state)); } catch { /* storage unavailable or full: keep running with in-memory state */ }
  };
  const schedule = () => {
    dirty = true;
    if (!storage) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(write, delay);
  };
  const emit = () => listeners.forEach((l) => l());

  const set = (next: Layout) => { if (next === state) return; state = next; schedule(); emit(); };

  return {
    getState: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    update(fn: (l: Layout) => Layout) { set(fn(state)); },
    setZone(id: ZoneId, patch: Partial<ZoneState>) {
      const cur = state.zones[id];
      const next = { ...cur, ...patch };
      if (!next.visible) next.maximized = false; // a hidden panel never stays maximised
      if (next.visible === cur.visible && next.size === cur.size && next.active === cur.active && next.maximized === cur.maximized) return;
      set({ ...state, zones: { ...state.zones, [id]: next } });
    },
    toggleZone(id: ZoneId) { this.setZone(id, { visible: !state.zones[id].visible }); },
    setActive(activity: ActivityId) {
      if (state.activityBar.active === activity) return;
      set({ ...state, activityBar: { ...state.activityBar, active: activity } });
    },
    setDensity(density: Density) {
      if (state.density === density) return;
      set({ ...state, density });
    },
    /** "Reset layout": back to the defaults, written immediately. */
    reset() { state = defaultLayout(); dirty = true; if (timer !== undefined) clearTimeout(timer); write(); emit(); },
    /** Write any pending change now (pagehide / tests). */
    flush() { if (timer !== undefined) clearTimeout(timer); write(); },
    dispose() { if (timer !== undefined) clearTimeout(timer); listeners.clear(); },
  };
}
export type LayoutStore = ReturnType<typeof createLayoutStore>;

/** App-wide singleton. */
export const layoutStore: LayoutStore = createLayoutStore();
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => layoutStore.flush());
  document.addEventListener("visibilitychange", () => { if (document.hidden) layoutStore.flush(); });
}
