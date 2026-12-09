import { describe, expect, it } from "vitest";
import { clamp, computePosition, OPPOSITE, spaceOn } from "./position.js";

const vp = { width: 1000, height: 800 };
const anchor = { x: 100, y: 100, width: 80, height: 32 };
const box = { width: 200, height: 120 };

describe("computePosition", () => {
  it("places below, start-aligned, with the offset", () => {
    const r = computePosition({ anchor, floating: box, viewport: vp });
    expect(r).toMatchObject({ x: 100, y: 100 + 32 + 4, side: "bottom", clamped: false });
  });
  it("aligns end and center on the cross axis", () => {
    expect(computePosition({ anchor, floating: box, viewport: vp, align: "end" }).x).toBe(8); // 100+80-200 = -20, clamped to the padding
    expect(computePosition({ anchor: { ...anchor, x: 500 }, floating: box, viewport: vp, align: "end" }).x).toBe(500 + 80 - 200);
    expect(computePosition({ anchor: { ...anchor, x: 400 }, floating: box, viewport: vp, align: "center" }).x).toBe(400 + 40 - 100);
  });
  it("flips to the top when there is no room below and more above", () => {
    const low = { x: 100, y: 740, width: 80, height: 32 };
    const r = computePosition({ anchor: low, floating: box, viewport: vp });
    expect(r.side).toBe("top");
    expect(r.y).toBe(740 - 120 - 4);
  });
  it("does not flip when flip is false, or when the other side has less room", () => {
    const low = { x: 100, y: 740, width: 80, height: 32 };
    expect(computePosition({ anchor: low, floating: box, viewport: vp, flip: false }).side).toBe("bottom");
    const tiny = { width: 1000, height: 300 };
    // 300 px viewport: below has 300-132-8-4=156 >= 120, so it stays
    expect(computePosition({ anchor: { x: 0, y: 100, width: 10, height: 32 }, floating: box, viewport: tiny }).side).toBe("bottom");
    // too tall for both sides: stays on the side with more room (the preferred one when equal or larger)
    expect(computePosition({ anchor: { x: 0, y: 100, width: 10, height: 32 }, floating: { width: 50, height: 500 }, viewport: tiny }).side).toBe("bottom");
  });
  it("clamps to the viewport with the padding on both axes", () => {
    const r = computePosition({ anchor: { x: 950, y: 10, width: 40, height: 20 }, floating: box, viewport: vp });
    expect(r.x).toBe(1000 - 200 - 8);
    expect(r.clamped).toBe(true);
    const left = computePosition({ anchor: { x: 2, y: 10, width: 40, height: 20 }, floating: box, viewport: vp, align: "end" });
    expect(left.x).toBe(8);
  });
  it("supports left and right sides with vertical alignment", () => {
    const r = computePosition({ anchor, floating: box, viewport: vp, side: "right", align: "center" });
    expect(r.side).toBe("right");
    expect(r.x).toBe(180 + 4);
    expect(r.y).toBe(100 + 16 - 60);
    const l = computePosition({ anchor: { x: 20, y: 100, width: 40, height: 32 }, floating: box, viewport: vp, side: "left" });
    expect(l.side).toBe("right"); // 20 px to the left is not enough: flips
  });
  it("reports the room on the used side for max-height", () => {
    const r = computePosition({ anchor, floating: box, viewport: vp });
    expect(r.maxSize).toBe(800 - 132 - 8 - 4);
  });
  it("never returns a box outside a viewport smaller than the box", () => {
    const r = computePosition({ anchor, floating: { width: 2000, height: 2000 }, viewport: vp });
    expect(r.x).toBe(8);
    expect(r.y).toBe(8);
  });
});

describe("helpers", () => {
  it("spaceOn is never negative", () => {
    expect(spaceOn("top", { x: 0, y: 0, width: 10, height: 10 }, vp, 4, 8)).toBe(0);
    expect(spaceOn("right", { x: 990, y: 0, width: 10, height: 10 }, vp, 4, 8)).toBe(0);
  });
  it("clamp handles an inverted range by returning the minimum", () => {
    expect(clamp(5, 10, 2)).toBe(10);
    expect(clamp(5, 0, 10)).toBe(5);
    expect(OPPOSITE.top).toBe("bottom");
  });
});
