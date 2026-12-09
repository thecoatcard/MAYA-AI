import { useCallback, useSyncExternalStore } from "react";
import type { ArtType } from "../lib/artifacts.js";

/** The artifact type filter, shared by the Artifacts page chips and the Artifacts side bar. Not persisted. */
let types: ReadonlySet<ArtType> = new Set();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const get = () => types;

/** Same shape as `useState<Set<ArtType>>` so the page code did not change. */
export function useArtifactTypes(): [Set<ArtType>, (u: Set<ArtType> | ((s: Set<ArtType>) => Set<ArtType>)) => void] {
  const cur = useSyncExternalStore(subscribe, get, get);
  const set = useCallback((u: Set<ArtType> | ((s: Set<ArtType>) => Set<ArtType>)) => {
    const next = typeof u === "function" ? u(new Set(types)) : u;
    types = next;
    listeners.forEach((l) => l());
  }, []);
  return [cur as Set<ArtType>, set];
}
