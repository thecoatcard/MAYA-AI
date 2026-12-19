// Remembered window geometry. Pure sanitising so a corrupt/offscreen state file can never produce an unusable window.
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

export const MIN_WIDTH = 900;
export const MIN_HEIGHT = 600;
export const DEFAULT_STATE = { width: 1180, height: 780, maximized: false };

const int = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined);

/** @param displays array of {x,y,width,height} work areas. */
export function sanitizeState(saved, displays) {
  const out = { ...DEFAULT_STATE };
  saved = saved && typeof saved === "object" ? saved : {};
  const w = int(saved.width), h = int(saved.height);
  if (w !== undefined) out.width = Math.min(Math.max(w, MIN_WIDTH), 10000);
  if (h !== undefined) out.height = Math.min(Math.max(h, MIN_HEIGHT), 10000);
  const x = int(saved.x), y = int(saved.y);
  const areas = (displays ?? []).filter(d => d.width > 0 && d.height > 0);
  let target = areas[0];
  if (x !== undefined && y !== undefined) {
    let overlap = 0;
    for (const d of areas) {
      const ox = Math.min(x + out.width, d.x + d.width) - Math.max(x, d.x);
      const oy = Math.min(y + out.height, d.y + d.height) - Math.max(y, d.y);
      const area = Math.max(0, ox) * Math.max(0, oy);
      if (area > overlap) { overlap = area; target = d; }
    }
    if (target && overlap) { out.x = x; out.y = y; }
  }
  if (target) {
    out.width = Math.min(target.width, out.width);
    out.height = Math.min(target.height, out.height);
    if (out.x !== undefined) {
      out.x = Math.max(target.x, Math.min(out.x, target.x + target.width - out.width));
      out.y = Math.max(target.y, Math.min(out.y, target.y + target.height - out.height));
    }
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

export function fitNormalBounds(bounds, area) {
  if (!exceedsWorkArea(bounds, area, 0)) return null;
  const { x = area.x, y = area.y, width, height } = sanitizeState(bounds, [area]);
  return { x, y, width, height };
}

export function loadState(file, displays) {
  try { return sanitizeState(JSON.parse(readFileSync(file, "utf8")), displays); } catch { return sanitizeState(null, displays); }
}

const pending = new Map();
export function saveState(file, state) {
  const snapshot = JSON.stringify(state);
  const run = (pending.get(file) ?? Promise.resolve()).then(async () => {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(tmp, snapshot, { flag: "wx" });
      await rename(tmp, file);
    } catch { /* keep previous usable state */ }
    finally { try { await unlink(tmp); } catch { /* already renamed */ } }
  }).finally(() => { if (pending.get(file) === run) pending.delete(file); });
  pending.set(file, run);
  return run;
}
