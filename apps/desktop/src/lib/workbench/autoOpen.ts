import { AUTO_OPEN_MAX_RATIO, AUTO_OPEN_MIN_BODY_H, ZONE_LIMITS } from "../layout/schema.js";

/** When may the bottom panel open on its own (a command or job started)? Pure, unit tested. */
export interface AutoOpenInput {
  /** the "Auto-open panel" setting */ enabled: boolean;
  narrow: boolean; panelVisible: boolean;
  /** the user closed a panel that had opened itself: stay closed until they open it by hand */ dismissed: boolean;
  /** height of the editor column (below the title bar); when known and below AUTO_OPEN_MIN_BODY_H nothing opens by itself */ bodyHeight?: number;
}
export const shouldAutoOpen = (i: AutoOpenInput): boolean =>
  i.enabled && !i.narrow && !i.panelVisible && !i.dismissed && (i.bodyHeight === undefined || i.bodyHeight >= AUTO_OPEN_MIN_BODY_H);
/** Size an automatic open may use: the stored size, capped at 30% of the column (never below the panel minimum). */
export const autoOpenSize = (stored: number, bodyHeight: number): number => Math.max(ZONE_LIMITS.bottomPanel.min, Math.min(stored, Math.round(bodyHeight * AUTO_OPEN_MAX_RATIO)));

/** Tracks open/close transitions of the panel to learn whether the user dismissed an automatic open. */
export interface AutoOpenMemory { autoOpened: boolean; dismissed: boolean }
export const FRESH_MEMORY: AutoOpenMemory = { autoOpened: false, dismissed: false };
export function onPanelVisibility(m: AutoOpenMemory, visible: boolean, byAuto: boolean): AutoOpenMemory {
  if (visible) return byAuto ? { autoOpened: true, dismissed: m.dismissed } : { autoOpened: false, dismissed: false };
  return m.autoOpened ? { autoOpened: false, dismissed: true } : { autoOpened: false, dismissed: m.dismissed };
}
