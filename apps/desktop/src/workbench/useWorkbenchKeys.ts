import { useEffect } from "react";
import { nextPane } from "../lib/layout/focus.js";
import { ACTIVITIES } from "./ActivityBar.js";
import { layoutStore } from "../lib/layout/store.js";
import { revealPanel, selectTerminalView } from "../lib/workbench/bus.js";
import type { WorkbenchApi } from "./useWorkbench.js";

export const PANE_ORDER = ["titlebar", "activity-bar", "side-bar", "editor", "right-panel", "bottom-panel", "status-bar"] as const;
type Pane = (typeof PANE_ORDER)[number];
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const remembered = new Map<string, HTMLElement>();
const available = (el: HTMLElement) =>
  !el.closest("[inert], [hidden]") && el.getClientRects().length > 0;

const visiblePanes = (): Pane[] => PANE_ORDER.filter((p) => {
  const el = document.querySelector<HTMLElement>(`[data-pane="${p}"]`);
  return !!el && !el.hasAttribute("data-collapsed") && available(el) && el.getBoundingClientRect().width > 0;
});

export function focusPane(p: Pane) {
  const el = document.querySelector<HTMLElement>(`[data-pane="${p}"]`);
  if (!el) return;
  const mem = remembered.get(p);
  const target = mem && el.contains(mem) && available(mem)
    ? mem : Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).find(available) ?? el;
  target.focus({ preventScroll: true });
}

const editable = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** Global workbench shortcuts: Ctrl+B side bar, Ctrl+J bottom panel, Ctrl+Alt+B right panel, Ctrl+Alt+1..7 / Ctrl+, activities, F6 / Shift+F6 panes. */
export function useWorkbenchKeys(wb: WorkbenchApi) {
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      const pane = t?.closest?.("[data-pane]")?.getAttribute("data-pane");
      if (pane && t) remembered.set(pane, t);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.code === "Backquote") {
        e.preventDefault();
        const panel = layoutStore.getState().zones.bottomPanel;
        if (panel.active === "terminal" && panel.visible) layoutStore.setZone("bottomPanel", { visible: false });
        else {
          selectTerminalView("shells");
          revealPanel("bottomPanel", "terminal");
        }
        return;
      }
      if (e.target instanceof HTMLElement && e.target.closest(".interactive-terminal-emulator")) return;
      if (e.key === "F6" && !e.altKey && !mod) {
        const cur = (document.activeElement as HTMLElement | null)?.closest?.("[data-pane]")?.getAttribute("data-pane") as Pane | null | undefined;
        const n = nextPane(PANE_ORDER, visiblePanes(), cur ?? null, e.shiftKey ? -1 : 1);
        if (n) { e.preventDefault(); focusPane(n); }
        return;
      }
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (!e.altKey && !e.shiftKey && k === "b") { e.preventDefault(); wb.toggleSideBar(); return; }
      if (!e.altKey && !e.shiftKey && k === "j") { e.preventDefault(); wb.toggleBottomPanel(); return; }
      if (!e.altKey && !e.shiftKey && e.key === ",") { e.preventDefault(); wb.activate("settings"); return; }
      if (e.altKey && !e.shiftKey && k === "b") { e.preventDefault(); wb.toggleRightPanel(); return; }
      if (e.altKey && !e.shiftKey && /^Digit[1-8]$/.test(e.code)) {
        if (editable(e.target) && e.getModifierState?.("AltGraph")) return; // AltGr+digit types characters on some layouts
        const a = ACTIVITIES[Number(e.code.slice(5)) - 1];
        if (a) { e.preventDefault(); wb.navigate(a.id); }
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn);
    return () => { window.removeEventListener("keydown", onKey, true); document.removeEventListener("focusin", onFocusIn); };
  }, [wb]);
}
