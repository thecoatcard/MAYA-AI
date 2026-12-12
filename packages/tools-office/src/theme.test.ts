import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_DOC_THEMES,
  DOC_THEME_SCHEMA_VERSION,
  defaultDocTheme,
  docThemeSchema,
  getDocThemePreset,
  hexToRgbTuple,
  listDocThemes,
  loadWorkspaceDocTheme,
  parseDocTheme,
  resolveDocTheme,
  stripHexHash,
} from "./theme.js";
import { createDocx } from "./docx.js";
import { createXlsx } from "./xlsx.js";
import { createPptx } from "./pptx.js";
import { createPdf } from "./pdf.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "coatcard-theme-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  }
});

describe("coatcard-doc-theme/1 schema & presets", () => {
  it("provides executive-navy as default and includes corporate-slate, modern-indigo, warm-terracotta", () => {
    const def = defaultDocTheme();
    expect(def.schema).toBe(DOC_THEME_SCHEMA_VERSION);
    expect(def.name).toBe("executive-navy");
    expect(def.colors.primary).toBe("#1F3A5F");

    const names = listDocThemes().map((t) => t.name);
    expect(names).toEqual(["executive-navy", "corporate-slate", "modern-indigo", "warm-terracotta"]);
    for (const name of names) {
      expect(docThemeSchema.parse(BUILTIN_DOC_THEMES[name])).toEqual(getDocThemePreset(name));
    }
  });

  it("normalizes lowercase hex colors and rejects invalid schemas or coatcard-theme/1", () => {
    const valid = defaultDocTheme();
    valid.colors.primary = "#1f3a5f";
    expect(parseDocTheme(valid).colors.primary).toBe("#1F3A5F");

    expect(() => parseDocTheme({ ...valid, schema: "coatcard-theme/1" })).toThrow();
    expect(() => parseDocTheme({ ...valid, extraKey: true })).toThrow();
    expect(() => parseDocTheme({ ...valid, colors: { ...valid.colors, primary: "1F3A5F" } })).toThrow();
    expect(() => parseDocTheme({ ...valid, colors: { ...valid.colors, chart: [] } })).toThrow();
  });

  it("loads workspace .coatcard/theme.json and falls back to default when missing or invalid", async () => {
    const cwd = tmp();
    expect(await loadWorkspaceDocTheme(cwd)).toBeNull();
    expect((await resolveDocTheme(cwd)).name).toBe("executive-navy");
    expect((await resolveDocTheme(cwd, "warm-terracotta")).name).toBe("warm-terracotta");

    mkdirSync(join(cwd, ".coatcard"), { recursive: true });
    const slate = getDocThemePreset("corporate-slate")!;
    writeFileSync(join(cwd, ".coatcard", "theme.json"), JSON.stringify(slate));
    expect((await loadWorkspaceDocTheme(cwd))?.name).toBe("corporate-slate");
    expect((await resolveDocTheme(cwd)).colors.primary).toBe(slate.colors.primary);

    // Invalid theme.json throws on direct load, falls back in resolveDocTheme
    writeFileSync(join(cwd, ".coatcard", "theme.json"), "{bad json");
    await expect(loadWorkspaceDocTheme(cwd)).rejects.toThrow();
    expect((await resolveDocTheme(cwd)).name).toBe("executive-navy");
  });

  it("converts hex colors for OOXML and pdf-lib", () => {
    expect(stripHexHash("#1f3a5f")).toBe("1F3A5F");
    const [r, g, b] = hexToRgbTuple("#1F3A5F");
    expect(r).toBeCloseTo(31 / 255, 4);
    expect(g).toBeCloseTo(58 / 255, 4);
    expect(b).toBeCloseTo(95 / 255, 4);
  });

  it("creates docx, xlsx, pptx, and pdf using workspace theme.json without errors", async () => {
    const cwd = tmp();
    mkdirSync(join(cwd, ".coatcard"), { recursive: true });
    writeFileSync(join(cwd, ".coatcard", "theme.json"), JSON.stringify(getDocThemePreset("modern-indigo")));
    const ctx = { cwd } as any;

    expect(await createDocx.run({ path: "a.docx", title: "T", blocks: [{ type: "heading", level: 1, text: "H" }] }, ctx)).toContain("a.docx");
    expect(await createXlsx.run({ path: "a.xlsx", sheets: [{ name: "S", header: true, rows: [["A", "B"], [1, 2]] }] }, ctx)).toContain("a.xlsx");
    expect(await createPptx.run({ path: "a.pptx", slides: [{ title: "Slide 1", bullets: ["One"] }] }, ctx)).toContain("a.pptx");
    expect(await createPdf.run({ path: "a.pdf", title: "T", blocks: [{ type: "paragraph", text: "Hello" }] }, ctx)).toContain("a.pdf");
  });
});
