import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const DOC_THEME_SCHEMA_VERSION = "coatcard-doc-theme/1" as const;
export const DEFAULT_DOC_THEME_NAME = "executive-navy" as const;

export const hexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Expected #RRGGBB hex color")
  .transform((v) => v.toUpperCase());

export const docThemeSchema = z
  .object({
    schema: z.literal(DOC_THEME_SCHEMA_VERSION),
    name: z.string().min(1),
    colors: z
      .object({
        primary: hexColorSchema,
        accent: hexColorSchema,
        text: hexColorSchema,
        muted: hexColorSchema,
        surface: hexColorSchema,
        border: hexColorSchema,
        chart: z.array(hexColorSchema).min(1),
      })
      .strict(),
    fonts: z
      .object({
        heading: z.string().min(1),
        body: z.string().min(1),
        mono: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type DocTheme = z.infer<typeof docThemeSchema>;

const PRESETS: readonly DocTheme[] = [
  {
    schema: DOC_THEME_SCHEMA_VERSION,
    name: "executive-navy",
    colors: {
      primary: "#1F3A5F",
      accent: "#2E86AB",
      text: "#1E293B",
      muted: "#64748B",
      surface: "#F8FAFC",
      border: "#CBD5E1",
      chart: ["#1F3A5F", "#2E86AB", "#48A9A6", "#E4572E", "#F3A712", "#669BBC", "#8D99AE"],
    },
    fonts: {
      heading: "Calibri",
      body: "Calibri",
      mono: "Consolas",
    },
  },
  {
    schema: DOC_THEME_SCHEMA_VERSION,
    name: "corporate-slate",
    colors: {
      primary: "#334155",
      accent: "#0284C7",
      text: "#0F172A",
      muted: "#64748B",
      surface: "#F1F5F9",
      border: "#CBD5E1",
      chart: ["#334155", "#0284C7", "#0D9488", "#D97706", "#DC2626", "#7C3AED", "#475569"],
    },
    fonts: {
      heading: "Calibri",
      body: "Calibri",
      mono: "Consolas",
    },
  },
  {
    schema: DOC_THEME_SCHEMA_VERSION,
    name: "modern-indigo",
    colors: {
      primary: "#312E81",
      accent: "#6366F1",
      text: "#1E1B4B",
      muted: "#6B7280",
      surface: "#EEF2FF",
      border: "#C7D2FE",
      chart: ["#312E81", "#6366F1", "#10B981", "#F59E0B", "#EC4899", "#06B6D4", "#8B5CF6"],
    },
    fonts: {
      heading: "Calibri",
      body: "Calibri",
      mono: "Consolas",
    },
  },
  {
    schema: DOC_THEME_SCHEMA_VERSION,
    name: "warm-terracotta",
    colors: {
      primary: "#9A3412",
      accent: "#EA580C",
      text: "#292524",
      muted: "#78716C",
      surface: "#FFF7ED",
      border: "#FED7AA",
      chart: ["#9A3412", "#EA580C", "#D97706", "#65A30D", "#0D9488", "#B45309", "#7C2D12"],
    },
    fonts: {
      heading: "Calibri",
      body: "Calibri",
      mono: "Consolas",
    },
  },
];

export const BUILTIN_DOC_THEMES: Record<string, DocTheme> = Object.fromEntries(
  PRESETS.map((p) => [p.name, p]),
);

/** Return a fresh copy of the default document theme ("executive-navy"). */
export function defaultDocTheme(): DocTheme {
  const base = BUILTIN_DOC_THEMES[DEFAULT_DOC_THEME_NAME]!;
  return {
    ...base,
    colors: { ...base.colors, chart: [...base.colors.chart] },
    fonts: { ...base.fonts },
  };
}

/** Look up a built-in document theme preset by name. */
export function getDocThemePreset(name: string): DocTheme | undefined {
  const base = BUILTIN_DOC_THEMES[name];
  if (!base) return undefined;
  return {
    ...base,
    colors: { ...base.colors, chart: [...base.colors.chart] },
    fonts: { ...base.fonts },
  };
}

/** List all built-in document theme presets. */
export function listDocThemes(): DocTheme[] {
  return PRESETS.map((p) => getDocThemePreset(p.name)!);
}

/** Parse and validate a JSON string or object against `coatcard-doc-theme/1`. */
export function parseDocTheme(input: unknown): DocTheme {
  return docThemeSchema.parse(input);
}

/**
 * Load `<cwd>/.coatcard/theme.json` if present.
 * Returns `null` when the file does not exist; throws on invalid JSON or schema mismatch.
 */
export async function loadWorkspaceDocTheme(cwd: string): Promise<DocTheme | null> {
  const file = join(cwd, ".coatcard", "theme.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  return parseDocTheme(JSON.parse(raw));
}

/**
 * Resolve the effective document theme for a workspace:
 * 1. Explicit preset name (if provided)
 * 2. `<cwd>/.coatcard/theme.json` (if present and valid; invalid files fall back to default)
 * 3. `defaultDocTheme()` (`executive-navy`)
 */
export async function resolveDocTheme(cwd: string, presetName?: string): Promise<DocTheme> {
  if (presetName) {
    const preset = getDocThemePreset(presetName);
    if (preset) return preset;
  }
  try {
    const ws = await loadWorkspaceDocTheme(cwd);
    if (ws) return ws;
  } catch {
    // Malformed workspace theme.json falls back to the built-in default.
  }
  return defaultDocTheme();
}

/** Strip leading `#` and uppercase for OOXML/docx/exceljs/pptxgenjs hex colors. */
export function stripHexHash(hex: string): string {
  return hex.replace(/^#/, "").toUpperCase();
}

/** Convert `#RRGGBB` to normalized `[r, g, b]` tuple in `[0, 1]` for `pdf-lib`'s `rgb()`. */
export function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = stripHexHash(hex);
  const n = parseInt(clean, 16);
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}
