import { useSyncExternalStore } from "react";
import { themeStore } from "../lib/theme/store.js";
import { BUILTIN_THEMES } from "../lib/theme/registry.js";

/** "system" or a theme id. Legacy "light" / "dark" are still accepted by setPref. */
export type ThemePref = string;

/**
 * Theme state and actions (shared store, so every caller sees the same theme).
 * Existing surface: `pref`, `resolved` ("light" | "dark", for the sun/moon icon), `setPref`, `toggle`.
 * Extended: `themeId` (shown theme), `savedId`, `builtins`, `userThemes`, `preview`, `importTheme`, `removeUserTheme`, `exportJson`.
 */
export function useTheme() {
  const s = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot, themeStore.getSnapshot);
  return {
    pref: s.pref as ThemePref,
    resolved: s.resolved,
    themeId: s.activeId,
    savedId: s.savedId,
    pair: s.pair,
    builtins: BUILTIN_THEMES,
    userThemes: s.userThemes,
    setPref: (p: ThemePref) => themeStore.setPref(p),
    toggle: () => themeStore.toggle(),
    preview: (id: string | null) => themeStore.preview(id),
    importTheme: (text: string) => themeStore.importTheme(text),
    removeUserTheme: (id: string) => themeStore.removeUserTheme(id),
    exportJson: (id?: string) => themeStore.exportJson(id),
  };
}
