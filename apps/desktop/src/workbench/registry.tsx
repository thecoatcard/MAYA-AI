import { useSyncExternalStore, type ReactNode } from "react";
import type { ActivityId } from "../lib/layout/schema.js";

/**
 * Extension points of the workbench. Stages 2-5 plug in here instead of editing the shell:
 *   registerSideBarView({ id: "tasks", title, render })        -> content of the Side Bar for an activity (no view = page uses the full width)
 *   registerPanelView({ id, title, zone: "bottomPanel", render }) -> a tab in the bottom / right panel
 *   registerStatusItem({ id, side: "left" | "right", order, render }) -> an item in the status bar
 * Each `render` is a component body (hooks allowed). Registering returns an unregister function.
 */
export interface SideBarView { id: ActivityId; title: string; render: () => ReactNode }
/** Count pill on a panel tab. `tone` picks the colour; `label` is the accessible text ("2 running"). */
export interface PanelBadge { count: number; tone?: "accent" | "warn" | "bad"; label: string }
export interface PanelView {
  id: string; title: string; zone: "rightPanel" | "bottomPanel"; order?: number; render: () => ReactNode;
  /** a hook (called inside the tab's own component): the tab badge, or null for none */
  useBadge?: () => PanelBadge | null;
}
export interface StatusItem {
  id: string; side: "left" | "right"; order?: number; render: () => ReactNode;
  /** when the bar is too narrow the lowest priority goes first (default 50) */
  priority?: number;
}

function createRegistry<T extends { id: string }>() {
  let items: T[] = [];
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  return {
    register(item: T) {
      items = [...items.filter((i) => i.id !== item.id), item];
      emit();
      return () => { if (items.includes(item)) { items = items.filter((i) => i !== item); emit(); } };
    },
    get: () => items,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

const sideBarViews = createRegistry<SideBarView>();
const panelViews = createRegistry<PanelView>();
const statusItems = createRegistry<StatusItem>();

export const registerSideBarView = sideBarViews.register;
export const registerPanelView = panelViews.register;
export const registerStatusItem = statusItems.register;

export const useSideBarViews = () => useSyncExternalStore(sideBarViews.subscribe, sideBarViews.get, sideBarViews.get);
export const usePanelViews = (zone: PanelView["zone"]) => useSyncExternalStore(panelViews.subscribe, panelViews.get, panelViews.get).filter((v) => v.zone === zone).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
export const useStatusItems = (side: StatusItem["side"]) => useSyncExternalStore(statusItems.subscribe, statusItems.get, statusItems.get).filter((v) => v.side === side).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

/** Renders a registered `render` function as its own component, so hooks inside it are legal. */
export function Slot({ render }: { render: () => ReactNode }) { return <>{render()}</>; }
