import { applyTheme } from "./apply.js";
import { DEFAULT_DARK_ID, DEFAULT_LIGHT_ID, exportThemeJson, findTheme, importUserTheme, loadUserThemes, resolveTheme, saveUserThemes, isBuiltinId, type ImportResult } from "./registry.js";
import type { ThemeDef } from "./schema.js";

/**
 * External theme store (module singleton, shared by every useTheme() caller).
 * `pref` is "system" or a theme id. "system" follows the OS light/dark setting using the user's chosen light/dark pair.
 * Legacy stored values "light"/"dark" map to the Coatcard pair.
 */
export const THEME_KEY = "coatcard.theme";
export const PAIR_KEY = "coatcard.theme.pair";
export interface ThemePair { light: string; dark: string }

export interface ThemeState {
  pref: string;
  pair: ThemePair;
  userThemes: ThemeDef[];
  previewId: string | null;
  sysDark: boolean;
  /** Theme currently shown (preview wins over the saved choice). */
  activeId: string;
  /** Saved choice resolved to a concrete theme id (ignores preview). */
  savedId: string;
  resolved: "light" | "dark";
}

const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };
const systemDark = () => typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)").matches : true;

export function normalizePref(v: string | null | undefined): string {
  if (!v) return DEFAULT_DARK_ID;
  if (v === "dark") return DEFAULT_DARK_ID;
  if (v === "light") return DEFAULT_LIGHT_ID;
  return v;
}

function readPair(user: ThemeDef[]): ThemePair {
  const pair: ThemePair = { light: DEFAULT_LIGHT_ID, dark: DEFAULT_DARK_ID };
  try {
    const p = JSON.parse(lsGet(PAIR_KEY) ?? "null") as Partial<ThemePair> | null;
    const l = p?.light && findTheme(p.light, user), d = p?.dark && findTheme(p.dark, user);
    if (l && l.type === "light") pair.light = l.id;
    if (d && d.type !== "light") pair.dark = d.id;
  } catch { /* defaults */ }
  return pair;
}

let userThemes: ThemeDef[] = [];
let pref = DEFAULT_DARK_ID;
let pair: ThemePair = { light: DEFAULT_LIGHT_ID, dark: DEFAULT_DARK_ID };
let previewId: string | null = null;
let sysDark = true;
let snapshot: ThemeState;
let started = false;
const listeners = new Set<() => void>();

function compute(): ThemeState {
  const saved = pref === "system" ? (sysDark ? pair.dark : pair.light) : pref;
  const savedDef = findTheme(saved, userThemes) ?? findTheme(sysDark ? DEFAULT_DARK_ID : DEFAULT_LIGHT_ID, [])!;
  const activeDef = (previewId && findTheme(previewId, userThemes)) || savedDef;
  return { pref, pair, userThemes, previewId, sysDark, activeId: activeDef.id, savedId: savedDef.id, resolved: activeDef.type === "light" ? "light" : "dark" };
}

let appliedId = "";
function commit(animate: boolean, persistCache = true, force = false) {
  snapshot = compute();
  if (force || appliedId !== snapshot.activeId) {
    const def = findTheme(snapshot.activeId, userThemes)!;
    applyTheme(resolveTheme(def), { animate: animate && started, persist: persistCache });
    appliedId = snapshot.activeId;
  }
  started = true;
  listeners.forEach((l) => l());
}

function init() {
  if (snapshot) return;
  userThemes = loadUserThemes();
  pref = normalizePref(lsGet(THEME_KEY));
  if (pref !== "system" && !findTheme(pref, userThemes)) pref = DEFAULT_DARK_ID;
  pair = readPair(userThemes);
  sysDark = systemDark();
  commit(false);
  if (typeof matchMedia === "function") {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", () => { sysDark = mq.matches; commit(true); });
  }
}

export const themeStore = {
  subscribe(l: () => void) { init(); listeners.add(l); return () => { listeners.delete(l); }; },
  getSnapshot(): ThemeState { init(); return snapshot; },

  /** Chooses "system" or a theme id (legacy "light"/"dark" accepted). Also remembers it as the light or dark favourite. */
  setPref(next: string) {
    init();
    const id = next === "system" ? "system" : normalizePref(next);
    if (id !== "system") {
      const def = findTheme(id, userThemes);
      if (!def) return;
      pair = def.type === "light" ? { ...pair, light: id } : { ...pair, dark: id };
      lsSet(PAIR_KEY, JSON.stringify(pair));
    }
    pref = id;
    previewId = null;
    lsSet(THEME_KEY, pref);
    commit(true, true, true);
  },

  /** Temporary live preview (hover/keyboard focus). Pass null to revert to the saved choice. */
  preview(id: string | null) {
    init();
    if (id !== null && !findTheme(id, userThemes)) return;
    if (id === previewId) return;
    previewId = id;
    commit(true, id === null);
  },

  /** Title-bar sun/moon: switch to the favourite theme of the opposite brightness. */
  toggle() {
    init();
    const cur = compute();
    this.setPref(cur.resolved === "dark" ? pair.light : pair.dark);
  },

  importTheme(text: string): ImportResult {
    init();
    const r = importUserTheme(text, userThemes);
    if (r.ok) { userThemes = r.list; saveUserThemes(userThemes); commit(false, true, true); }
    return r;
  },

  removeUserTheme(id: string) {
    init();
    if (isBuiltinId(id)) return;
    userThemes = userThemes.filter((t) => t.id !== id);
    saveUserThemes(userThemes);
    if (pair.light === id) pair = { ...pair, light: DEFAULT_LIGHT_ID };
    if (pair.dark === id) pair = { ...pair, dark: DEFAULT_DARK_ID };
    lsSet(PAIR_KEY, JSON.stringify(pair));
    if (pref === id) { pref = DEFAULT_DARK_ID; lsSet(THEME_KEY, pref); }
    if (previewId === id) previewId = null;
    commit(true);
  },

  /** JSON text of a theme (the active one by default), for export. */
  exportJson(id?: string): string | null {
    init();
    const def = findTheme(id ?? snapshot.activeId, userThemes);
    return def ? exportThemeJson(def) : null;
  },
};
