import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module without types
import { BORDER_SLACK, exceedsWorkArea, sanitizeState } from "./windowState.mjs";

const wa = { x: 0, y: 0, width: 1920, height: 1040 }; // 1080p display with a 40 px taskbar at the bottom

describe("maximised window versus the work area", () => {
  it("a window that fills the work area is fine", () => {
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1920, height: 1040 }, wa)).toBe(false);
  });
  it("tolerates the invisible sizing border Windows adds (about 8 px, 16 px of slack)", () => {
    expect(exceedsWorkArea({ x: -8, y: -8, width: 1936, height: 1056 }, wa)).toBe(false);
    expect(BORDER_SLACK).toBe(16);
  });
  it("detects a window that covers the taskbar (the full screen height)", () => {
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1920, height: 1080 }, wa)).toBe(true);
  });
  it("detects overlap on any edge (taskbar on the left, right or top)", () => {
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1920, height: 1040 }, { x: 60, y: 0, width: 1860, height: 1080 })).toBe(true);
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1860, height: 1080 })).toBe(true);
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 40, width: 1920, height: 1040 })).toBe(true);
  });
  it("works on a second display with an offset origin", () => {
    const second = { x: 1920, y: 0, width: 1280, height: 984 };
    expect(exceedsWorkArea({ x: 1920, y: 0, width: 1280, height: 984 }, second)).toBe(false);
    expect(exceedsWorkArea({ x: 1920, y: 0, width: 1280, height: 1024 }, second)).toBe(true);
  });
  it("is safe on missing input", () => {
    expect(exceedsWorkArea(undefined, wa)).toBe(false);
    expect(exceedsWorkArea({ x: 0, y: 0, width: 1, height: 1 }, undefined)).toBe(false);
  });
});

describe("saved window state", () => {
  it("still sanitises as before", () => {
    expect(sanitizeState({ width: 100, height: 100, maximized: true }, [wa])).toMatchObject({ width: 900, height: 600, maximized: true });
  });
});
