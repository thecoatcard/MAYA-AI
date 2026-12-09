import { z } from "zod";

/** Workbench layout model (global: sizes, visibility, active activity). Per-workspace tab state is Stage 5 (`editor` is a stub). */
export const LAYOUT_VERSION = 2;
/** The storage key keeps its historical name; the version lives in the blob's `v` field (v1 -> v2 is migrated in place). */
export const LAYOUT_KEY = "coatcard.layout.v1";
export const LAYOUT_CORRUPT_KEY = "coatcard.layout.corrupt";

export const ACTIVITY_IDS = ["chat", "tasks", "artifacts", "memory", "extensions", "activity", "settings"] as const;
export type ActivityId = (typeof ACTIVITY_IDS)[number];
export const ZONE_IDS = ["sideBar", "rightPanel", "bottomPanel"] as const;
export type ZoneId = (typeof ZONE_IDS)[number];
/** Control and row density (design system section 6); applied as `data-density` on <html> (lib/layout/density.ts). */
export const DENSITIES = ["comfortable", "compact"] as const;
export type Density = (typeof DENSITIES)[number];
export const DEFAULT_DENSITY: Density = "comfortable";

/** Size limits in px; `max` may be a percentage of the container ("70%"). */
export interface ZoneLimits { min: number; max: number | `${number}%`; def: number }
export const ZONE_LIMITS: Record<ZoneId, ZoneLimits> = {
  sideBar: { min: 200, max: 520, def: 280 },
  rightPanel: { min: 280, max: 560, def: 340 },
  bottomPanel: { min: 120, max: "70%", def: 240 },
};
/** The chat editor never gets narrower than this: the right panel shrinks, then auto-hides, first. */
export const EDITOR_MIN_W = 420;
/**
 * Vertical budget: the editor (chat) column keeps max(340px, 45% of the column) so the conversation is never squeezed by the
 * bottom panel. The panel shrinks first, then auto-hides.
 */
export const EDITOR_MIN_H = 340;
export const EDITOR_MIN_H_RATIO = 0.45;
export const editorMinHeight = (container: number): number => Math.max(EDITOR_MIN_H, Math.round(container * EDITOR_MIN_H_RATIO));
/** The bottom panel only opens by itself when the column is at least this tall, and then never beyond 30% of it. */
export const AUTO_OPEN_MIN_BODY_H = 560;
export const AUTO_OPEN_MAX_RATIO = 0.3;

const size = (def: number) => z.number().finite().min(0).max(10_000).catch(def);
const flag = (def: boolean) => z.boolean().catch(def);
const zone = (id: ZoneId, visible: boolean) =>
  z.object({ visible: flag(visible), size: size(ZONE_LIMITS[id].def), active: z.string().max(80).nullable().catch(null), maximized: flag(false) }).catch({ visible, size: ZONE_LIMITS[id].def, active: null, maximized: false });

export const LayoutSchema = z.object({
  v: z.literal(LAYOUT_VERSION),
  /** v2: density preference (no Settings UI yet; the default applies everywhere). */
  density: z.enum(DENSITIES).catch(DEFAULT_DENSITY),
  activityBar: z.object({ active: z.enum(ACTIVITY_IDS).catch("chat") }).catch({ active: "chat" }),
  zones: z.object({ sideBar: zone("sideBar", true), rightPanel: zone("rightPanel", false), bottomPanel: zone("bottomPanel", false) }).catch({
    sideBar: { visible: true, size: ZONE_LIMITS.sideBar.def, active: null, maximized: false },
    rightPanel: { visible: false, size: ZONE_LIMITS.rightPanel.def, active: null, maximized: false },
    bottomPanel: { visible: false, size: ZONE_LIMITS.bottomPanel.def, active: null, maximized: false },
  }),
  /** Stage 5 stub: open editor tabs (per workspace later). */
  editor: z.object({ tabs: z.array(z.string().max(200)).max(64).catch([]), active: z.string().max(200).nullable().catch(null) }).catch({ tabs: [], active: null }),
});
export type Layout = z.infer<typeof LayoutSchema>;
export type ZoneState = Layout["zones"][ZoneId];

export function defaultLayout(): Layout {
  return {
    v: LAYOUT_VERSION,
    density: DEFAULT_DENSITY,
    activityBar: { active: "chat" },
    zones: {
      sideBar: { visible: true, size: ZONE_LIMITS.sideBar.def, active: null, maximized: false },
      rightPanel: { visible: false, size: ZONE_LIMITS.rightPanel.def, active: null, maximized: false },
      bottomPanel: { visible: false, size: ZONE_LIMITS.bottomPanel.def, active: null, maximized: false },
    },
    editor: { tabs: [], active: null },
  };
}

/** One step per version: MIGRATIONS[n] upgrades a version-n blob to n+1. */
export type Migration = (raw: Record<string, unknown>) => Record<string, unknown>;
export const MIGRATIONS: Record<number, Migration> = {
  /** v1 -> v2: adds `density` (existing users keep the comfortable default). Every other field is untouched. */
  1: (raw) => ({ ...raw, density: DEFAULT_DENSITY }),
};

/** Upgrade a stored blob to `current`. Returns null for anything that is not a known, migratable layout (non-object, no/invalid version, future version, a failing step). */
export function migrate(raw: unknown, migrations: Record<number, Migration> = MIGRATIONS, current = LAYOUT_VERSION): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  let cur = raw as Record<string, unknown>;
  let v = cur.v;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > current) return null;
  while ((v as number) < current) {
    const step = migrations[v as number];
    if (!step) return null;
    try { cur = step(cur); } catch { return null; }
    v = (v as number) + 1;
    cur = { ...cur, v };
  }
  return cur;
}

/** Parse a raw string from storage. `ok:false` means the data was unusable (caller falls back to defaults and may keep the blob). */
export function parseLayout(text: string | null): { ok: true; layout: Layout; fromStorage: boolean } | { ok: false; reason: string } {
  if (text == null) return { ok: true, layout: defaultLayout(), fromStorage: false };
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { ok: false, reason: "not json" }; }
  const m = migrate(json);
  if (!m) return { ok: false, reason: "unknown version or shape" };
  const r = LayoutSchema.safeParse(m);
  return r.success ? { ok: true, layout: r.data, fromStorage: true } : { ok: false, reason: "invalid" };
}
