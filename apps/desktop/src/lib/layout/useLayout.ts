import { useSyncExternalStore } from "react";
import type { Layout } from "./schema.js";
import { layoutStore } from "./store.js";

export const useLayout = (): Layout => useSyncExternalStore(layoutStore.subscribe, layoutStore.getState, layoutStore.getState);
