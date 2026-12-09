import { layoutStore } from "./store.js";

/** Small command surface for layout actions; the command palette (Stage 4) registers these. */
export interface LayoutCommand { id: string; title: string; run: () => void }

export const resetLayout = () => layoutStore.reset();

export const LAYOUT_COMMANDS: readonly LayoutCommand[] = [
  { id: "workbench.resetLayout", title: "Workbench: Reset Layout", run: resetLayout },
  { id: "workbench.toggleSideBar", title: "View: Toggle Side Bar", run: () => layoutStore.toggleZone("sideBar") },
  { id: "workbench.toggleRightPanel", title: "View: Toggle Right Panel", run: () => layoutStore.toggleZone("rightPanel") },
  { id: "workbench.toggleBottomPanel", title: "View: Toggle Bottom Panel", run: () => layoutStore.toggleZone("bottomPanel") },
];

export function runLayoutCommand(id: string): boolean {
  const c = LAYOUT_COMMANDS.find((x) => x.id === id);
  c?.run();
  return !!c;
}
