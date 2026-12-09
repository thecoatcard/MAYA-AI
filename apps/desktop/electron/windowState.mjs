// Remembered window geometry. Pure sanitising so a corrupt/offscreen state file can never produce an unusable window.
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const MIN_WIDTH = 900;
export const MIN_HEIGHT = 600;
export const DEFAULT_STATE = { width: 1180, height: 780, maximized: false };

const int = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined);

/** @param displays array of {x,y,width,height} work areas. */
export function sanitizeState(saved, displays) {
  const out = { ...DEFAULT_STATE };
  if (!saved || typeof saved !== "object") return out;
  const w = int(saved.width), h = int(saved.height);
  if (w !== undefined) out.width = Math.min(Math.max(w, MIN_WIDTH), 10000);
  if (h !== undefined) out.height = Math.min(Math.max(h, MIN_HEIGHT), 10000);
  const x = int(saved.x), y = int(saved.y);
  if (x !== undefined && y !== undefined) {
    // keep the position only if a decent part of the window is on some display
    const visible = (displays ?? []).some((d) => {
      const ox = Math.min(x + out.width, d.x + d.width) - Math.max(x, d.x);
      const oy = Math.min(y + out.height, d.y + d.height) - Math.max(y, d.y);
      return ox >= 120 && oy >= 80;
    });
    if (visible) { out.x = x; out.y = y; }
  }
  out.maximized = saved.maximized === true;
  return out;
}

/** Windows adds an invisible sizing border (~8 px, more with display scaling) around a maximised window; allow that much. */
export const BORDER_SLACK = 16;
/** True when `b` sticks out past the work area `wa` by more than the sizing border (so it would cover the taskbar). */
export function exceedsWorkArea(b, wa, slack = BORDER_SLACK) {
  if (!b || !wa) return false;
  return b.x < wa.x - slack || b.y < wa.y - slack || b.x + b.width > wa.x + wa.width + slack || b.y + b.height > wa.y + wa.height + slack;
}

export function loadState(file, displays) {
  try { return sanitizeState(JSON.parse(readFileSync(file, "utf8")), displays); } catch { return sanitizeState(null, displays); }
}

export async function saveState(file, state) {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, file);
  } catch { /* best effort */ }
}
