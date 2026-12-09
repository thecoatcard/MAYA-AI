import type { DragEvent } from "react";

/** Custom dataTransfer type: an Artifacts card dragged onto the composer carries its file path. */
export const PATH_DRAG_TYPE = "application/x-coatcard-path";
export const startPathDrag = (e: DragEvent, path: string) => { e.dataTransfer.setData(PATH_DRAG_TYPE, path); e.dataTransfer.setData("text/plain", path); e.dataTransfer.effectAllowed = "copy"; };

