import { DEFAULT_DENSITY, DENSITIES, type Density } from "./schema.js";
import type { LayoutStore } from "./store.js";

/** Narrow an untrusted value (storage, attribute) to a density. */
export const asDensity = (v: unknown): Density => ((DENSITIES as readonly unknown[]).includes(v) ? (v as Density) : DEFAULT_DENSITY);

/** Sets `data-density` on <html>; the tokens in styles/tokens.css do the rest. Comfortable is the default and carries no override. */
export function applyDensity(density: Density, root: HTMLElement | undefined = typeof document === "undefined" ? undefined : document.documentElement): void {
  if (root) root.dataset.density = asDensity(density);
}

/** Applies the stored density now and on every change. Returns the unsubscribe function. (A Settings toggle later calls layoutStore.setDensity.) */
export function bindDensity(store: Pick<LayoutStore, "getState" | "subscribe">, root?: HTMLElement): () => void {
  let last: Density | null = null;
  const sync = () => { const d = store.getState().density; if (d !== last) { last = d; applyDensity(d, root); } };
  sync();
  return store.subscribe(sync);
}
