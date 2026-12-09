/**
 * Per-view side bar state (scroll position, filters, collapsed folders). Lives in memory so switching activities keeps it;
 * keys marked `persist` are also mirrored to localStorage (filters are cheap, scroll is not worth surviving a restart).
 */
export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void }
const KEY = "coatcard.sidebar.v1";

export function createViewStateStore(storage: StorageLike | null = (() => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } })()) {
  const mem = new Map<string, unknown>();
  const persisted: Record<string, unknown> = (() => {
    try { const v = storage?.getItem(KEY); const j = v ? JSON.parse(v) : null; return j && typeof j === "object" && !Array.isArray(j) ? j : {}; } catch { return {}; }
  })();
  const listeners = new Map<string, Set<() => void>>();
  const k = (view: string, key: string) => `${view}:${key}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => { clearTimeout(timer); timer = setTimeout(() => { try { storage?.setItem(KEY, JSON.stringify(persisted)); } catch { /* storage full or blocked */ } }, 250); };
  return {
    get<T>(view: string, key: string, def: T): T {
      const id = k(view, key);
      if (mem.has(id)) return mem.get(id) as T;
      if (id in persisted) return persisted[id] as T;
      return def;
    },
    set<T>(view: string, key: string, value: T, persist = false) {
      const id = k(view, key);
      if (Object.is(mem.get(id), value)) return;
      mem.set(id, value);
      if (persist) { persisted[id] = value; save(); }
      listeners.get(id)?.forEach((l) => l());
    },
    subscribe(view: string, key: string, fn: () => void) {
      const id = k(view, key);
      let s = listeners.get(id);
      if (!s) { s = new Set(); listeners.set(id, s); }
      s.add(fn);
      return () => { s.delete(fn); };
    },
    reset() { mem.clear(); for (const x of Object.keys(persisted)) delete persisted[x]; save(); },
  };
}
export type ViewStateStore = ReturnType<typeof createViewStateStore>;
export const viewState: ViewStateStore = createViewStateStore();
