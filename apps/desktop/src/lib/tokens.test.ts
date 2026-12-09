import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EASE, TOKEN_DEFAULTS, toPx, toSeconds, tokenPx, tokenSeconds } from "./tokens.js";

const css = readFileSync(join(__dirname, "..", "styles", "tokens.css"), "utf8");
/** Plain value of `--name` in the first declaration of tokens.css (the comfortable :root block). */
const declared = (name: string) => new RegExp(`(?:^|[\\s;{])${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim();
const compactBlock = /:root\[data-density="compact"\]\s*\{([^}]*)\}/.exec(css)![1]!;
const compact = (name: string) => new RegExp(`${name}:\\s*(\\d+)px`).exec(compactBlock)?.[1];

describe("tokens", () => {
  it("converts durations to seconds and sizes to px", () => {
    expect(toSeconds("160ms")).toBeCloseTo(0.16);
    expect(toSeconds("0.2s")).toBe(0.2);
    expect(toSeconds("junk")).toBe(0);
    expect(toPx("54px")).toBe(54);
  });
  it("falls back to the defaults without a DOM", () => {
    expect(tokenSeconds("--dur-base")).toBeCloseTo(0.16);
    expect(tokenPx("--titlebar-h")).toBe(36);
    expect(tokenPx("--control-h")).toBe(32);
  });
  it("every TOKEN_DEFAULTS value equals the plain value declared in tokens.css (one source for CSS and GSAP)", () => {
    for (const [name, value] of Object.entries(TOKEN_DEFAULTS)) expect(declared(name), name).toBe(value);
  });
  it("the GSAP ease strings equal --ease-out and --ease-in-out", () => {
    expect(declared("--ease-out")).toBe(EASE.out);
    expect(declared("--ease-in-out")).toBe(EASE.inOut);
  });
  it("old duration names alias the new ones and compact density only overrides declared names", () => {
    expect(declared("--t-fast")).toBe("var(--dur-fast)");
    expect(declared("--t-base")).toBe("var(--dur-base)");
    expect(declared("--t-slow")).toBe("var(--dur-slow)");
    for (const m of compactBlock.matchAll(/(--[a-z0-9-]+):/g)) expect(declared(m[1]!), m[1]).toBeTruthy();
  });
  it("the compact density values are the ones in the design doc (section 6)", () => {
    expect(["--control-h", "--control-h-sm", "--control-h-lg", "--row-h", "--table-row-h", "--activitybar-w"].map(compact)).toEqual(["28", "24", "32", "28", "28", "44"]);
  });
});
