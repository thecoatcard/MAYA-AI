import { useSyncExternalStore } from "react";
import { layoutStore } from "../layout/store.js";
import { intents } from "../sidebar/intents.js";
import { FRESH_MEMORY, autoOpenSize, onPanelVisibility, shouldAutoOpen, type AutoOpenMemory } from "./autoOpen.js";
import { prefsStore } from "./prefs.js";
import type { ProblemTarget } from "./problems.js";

/** Tab ids of the built-in panel views. */
export const BOTTOM_TABS = ["terminal", "jobs", "problems", "output"] as const;
export const RIGHT_TABS = ["plan", "task", "preview", "checkpoints"] as const;
export type BottomTab = (typeof BOTTOM_TABS)[number];
export type RightTab = (typeof RIGHT_TABS)[number];

/** Same breakpoint as the workbench (`NARROW_QUERY`): below it the right panel is not shown at all and nothing auto-opens. */
export const NARROW = "(max-width: 759px)";
export const isNarrow = () => typeof matchMedia === "function" && matchMedia(NARROW).matches;

export interface RevealOptions {
  /** move keyboard focus into the panel (an explicit user action); default false = never steal focus */
  focus?: boolean;
}

/** Show a panel and select one of its tabs. */
export function revealPanel(zone: "bottomPanel" | "rightPanel", tab: string, o: RevealOptions = {}) {
  layoutStore.setZone(zone, { visible: true, active: tab });
  if (o.focus) {
    // two frames: the zone animates in and the tab body mounts after the store update
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const body = document.querySelector<HTMLElement>(`[data-pane="${zone === "bottomPanel" ? "bottom-panel" : "right-panel"}"] [role="tabpanel"]`);
      const target = body?.querySelector<HTMLElement>("[data-autofocus]") ?? body;
      target?.focus({ preventScroll: true });
    }));
  }
}

/** Height of the workbench column the bottom panel lives in, or undefined when there is no DOM to measure. */
const bodyHeightNow = (): number | undefined => {
  if (typeof document === "undefined") return undefined;
  const h = document.querySelector<HTMLElement>(".wb-center")?.clientHeight;
  return h && h > 0 ? h : undefined;
};

let memory: AutoOpenMemory = FRESH_MEMORY;
let autoNext = false;
type TerminalView = "shells" | "output";
let terminalView: TerminalView = "shells";
const terminalListeners = new Set<() => void>();
const getTerminalView = () => terminalView;
function subscribeTerminalView(listener: () => void) {
  terminalListeners.add(listener);
  return () => { terminalListeners.delete(listener); };
}
export const useTerminalView = () => useSyncExternalStore(subscribeTerminalView, getTerminalView);
export function selectTerminalView(view: TerminalView) {
  if (terminalView === view) return;
  terminalView = view;
  terminalListeners.forEach((listener) => listener());
}

/** Called when a shell command / background job starts: opens the bottom panel on `tab` if the rules allow it. Never takes focus. */
export function autoOpenPanel(tab: BottomTab): boolean {
  const bp = layoutStore.getState().zones.bottomPanel;
  const bodyHeight = bodyHeightNow();
  if (!shouldAutoOpen({ enabled: prefsStore.get().autoOpenPanel, narrow: isNarrow(), panelVisible: bp.visible, dismissed: memory.dismissed, bodyHeight })) return false;
  autoNext = true;
  // never push the conversation out: an automatic open uses at most 30% of the column
  if (bodyHeight !== undefined && bp.size > autoOpenSize(bp.size, bodyHeight)) layoutStore.setZone("bottomPanel", { size: autoOpenSize(bp.size, bodyHeight) });
  if (tab === "terminal") selectTerminalView("output");
  revealPanel("bottomPanel", tab);
  return true;
}
/** Wire once: learns from the stored visibility whether a close dismissed an automatic open. */
export function trackAutoOpen(): () => void {
  let last = layoutStore.getState().zones.bottomPanel.visible;
  return layoutStore.subscribe(() => {
    const v = layoutStore.getState().zones.bottomPanel.visible;
    if (v === last) return;
    last = v;
    memory = onPanelVisibility(memory, v, autoNext);
    autoNext = false;
  });
}
export const _autoOpenMemory = () => memory;

/* ---- what the Preview tab shows ---- */
export interface PreviewTarget { path: string; nonce: number }
let preview: PreviewTarget | null = null;
let pn = 0;
const pl = new Set<() => void>();
export const previewStore = {
  get: () => preview,
  subscribe(fn: () => void) { pl.add(fn); return () => { pl.delete(fn); }; },
  set(path: string | null) { preview = path ? { path, nonce: ++pn } : null; pl.forEach((l) => l()); },
};
export const usePreviewTarget = () => useSyncExternalStore(previewStore.subscribe, previewStore.get, previewStore.get);
let artifactWorkspaceVersion = 0;
export const artifactScope = () => artifactWorkspaceVersion;
/** A completed file operation must not replace a different preview opened while it was pending. */
export function updateArtifactPath(from: string, to: string | null, scope = artifactScope()) {
  if (scope !== artifactScope()) return;
  if (intents.get().selArtifact === from) intents.setSelArtifact(to);
  if (previewStore.get()?.path === from) previewStore.set(to);
}
export function clearPreview() {
  intents.setSelArtifact(null);
  previewStore.set(null);
}
export function resetArtifactWorkspace() {
  artifactWorkspaceVersion++;
  clearPreview();
}
/** User clicked a file chip / "Open in panel": show it in the right panel's Preview tab (the panel stays closed in narrow windows). */
export function openPreview(path: string) {
  previewStore.set(path);
  if (!isNarrow()) revealPanel("rightPanel", "preview", { focus: false });
}

/* ---- jumping to the thing a problem or notice is about ---- */
const esc = (s: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&"));
export function chatTargetSelector(t: Extract<ProblemTarget, { kind: "chat" }>): string | null {
  if (t.itemId) return `[data-item-id="${esc(t.itemId)}"]`;
  if (t.turnId) return `[data-turn-id="${esc(t.turnId)}"]`;
  return null;
}
/** Scroll the chat to a message / turn and flash it. Retries for a few frames because the chat may have just been shown. */
export function scrollToChatTarget(t: Extract<ProblemTarget, { kind: "chat" }>): void {
  const sel = chatTargetSelector(t);
  if (!sel) return;
  let tries = 0;
  const attempt = () => {
    const el = document.querySelector<HTMLElement>(`.editor-chat ${sel}`);
    if (!el) { if (++tries < 20) requestAnimationFrame(attempt); return; }
    el.scrollIntoView({ block: "center", behavior: "auto" });
    el.classList.add("jump-target");
    setTimeout(() => el.classList.remove("jump-target"), 1800);
  };
  requestAnimationFrame(attempt);
}
