import { beforeEach, describe, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  chart: vi.fn(), mkdir: vi.fn(), write: vi.fn(), theme: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ mkdir: fake.mkdir, access: vi.fn() }));
vi.mock("./theme.js", () => ({
  resolveDocTheme: fake.theme,
  stripHexHash: (v: string) => v.replace(/^#/, ""),
}));
vi.mock("pptxgenjs", () => ({
  default: class Pptx {
    charts = { BAR: "bar", LINE: "line", PIE: "pie", DOUGHNUT: "doughnut" };
    ShapeType = { rect: "rect" };
    defineSlideMaster() {}
    addSlide() { return { addText: vi.fn(), addShape: vi.fn(), addChart: fake.chart }; }
    writeFile = fake.write;
  },
}));
import { createPptx } from "./pptx.js";

const labels = ["A", "B"];
const series = (values: number[]) => ({ name: "Measured", values });
const input = (chart: object) => ({ path: "fixture.pptx", slides: [{ title: "Chart", chart }] });
beforeEach(() => {
  vi.clearAllMocks();
  fake.theme.mockResolvedValue({ colors: { primary: "#111111", accent: "#222222" }, fonts: { heading: "Arial" } });
});

describe("CX17 PowerPoint chart validation", () => {
  it.each([
    ["missing value", { labels, series: [series([1])] }, /one value per category/],
    ["excess value", { labels, series: [series([1, 2, 3])] }, /one value per category/],
    ["infinity", { labels, series: [series([1, Infinity])] }, /number/i],
    ["NaN", { labels, series: [series([NaN, 1])] }, /number/i],
    ["empty categories", { labels: [], series: [series([])] }, /too small/i],
    ["clipped pie series", { type: "pie", labels, series: [series([1, 2]), series([3, 4])] }, /exactly one/],
    ["clipped doughnut series", { type: "doughnut", labels, series: [series([1, 2]), series([3, 4])] }, /exactly one/],
  ] as const)("rejects %s before reading theme or writing an output", async (_name, chart, error) => {
    const args = input(chart);
    expect(createPptx.schema.safeParse(args).success).toBe(false);
    await expect(createPptx.run(args, { cwd: process.cwd() })).rejects.toThrow(error);
    expect(fake.theme).not.toHaveBeenCalled();
    expect(fake.mkdir).not.toHaveBeenCalled();
    expect(fake.chart).not.toHaveBeenCalled();
    expect(fake.write).not.toHaveBeenCalled();
  });
  it("renders a chart on a continuation after a two-column slide", async () => {
    const chart = { type: "line", labels, series: [series([1, 2])] };
    await createPptx.run(createPptx.schema.parse({ path: "fixture.pptx", slides: [
      { title: "Columns", layout: "two-column", columns: [{ text: "Left" }, { text: "Right" }], chart },
    ] }), { cwd: process.cwd() });
    expect(fake.chart).toHaveBeenCalledExactlyOnceWith("line", chart.series.map(s => ({ ...s, labels })), expect.any(Object));
    expect(fake.write).toHaveBeenCalledOnce();
  });
  it("passes all signed, fractional and zero values through unchanged", async () => {
    const chart = { type: "line", labels, series: [series([0, -2.5]), { name: "Other", values: [1.25, 3] }] };
    await createPptx.run(createPptx.schema.parse(input(chart)), { cwd: process.cwd() });
    expect(fake.chart).toHaveBeenCalledExactlyOnceWith("line", chart.series.map((s) => ({ ...s, labels })), expect.any(Object));
    expect(fake.write).toHaveBeenCalledOnce();
  });
});
