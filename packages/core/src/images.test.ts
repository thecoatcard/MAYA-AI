import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.js";
import { compactHistory, estimateTokens } from "./compaction.js";
import { IMAGE_LIMITS, checkImageBytes, decodeImages, forModel, hydrateImages, imagePart, persistImages, saveAttachment, sniffImageMime, safeImageName, ImageError, attachmentsRoot } from "./images.js";
import { Permissions } from "./permissions.js";
import { ToolRegistry } from "./registry.js";
import { deleteSession, loadSession, saveSession } from "./session.js";
import type { Message, ModelProvider } from "./types.js";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const png = () => Buffer.from(PNG_B64, "base64");
const pngOf = (n: number) => Buffer.concat([png(), Buffer.alloc(n, 1)]); // distinct hash per n
const tmp = () => mkdtemp(join(tmpdir(), "cc-img-"));
const img = (n: number, name = `i${n}.png`) => imagePart(checkImageBytes(pngOf(n), "image/png", name));

describe("image validation", () => {
  it("sniffs magic bytes", () => {
    expect(sniffImageMime(png())).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Buffer.from("GIF89a....."))).toBe("image/gif");
    expect(sniffImageMime(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]))).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeUndefined();
  });
  it("rejects a declared mime that disagrees with the content, svg/bmp, and non-images", () => {
    expect(() => decodeImages([{ mime: "image/jpeg", dataBase64: PNG_B64 }])).toThrow(/does not match/);
    expect(() => decodeImages([{ mime: "image/svg+xml", dataBase64: PNG_B64 }])).toThrow(/unsupported image type/);
    expect(() => decodeImages([{ mime: "image/png", dataBase64: Buffer.from("hello world").toString("base64") }])).toThrow(/not a supported image/);
    expect(() => decodeImages([{ mime: "image/png", dataBase64: "!!!" }])).toThrow(ImageError);
    expect(decodeImages([{ name: "C:\\Users\\me\\secret dir\\shot.png", mime: "image/png", dataBase64: PNG_B64 }])[0].name).toBe("shot.png");
  });
  it("enforces count, per-image and total caps from the base64 length before decoding", () => {
    expect(() => decodeImages(Array.from({ length: 5 }, () => ({ mime: "image/png", dataBase64: PNG_B64 })))).toThrow(/At most 4/);
    const huge = "A".repeat(Math.ceil((IMAGE_LIMITS.eachBytes + 10) / 3) * 4);
    expect(() => decodeImages([{ mime: "image/png", dataBase64: huge }])).toThrow(/larger than 5 MB/);
    const four = "A".repeat(Math.ceil((4.5 * 1024 * 1024) / 3) * 4);
    expect(() => decodeImages([1, 2, 3].map(() => ({ mime: "image/png", dataBase64: four })))).toThrow(/12 MB in total/);
  });
  it("names carry no path", () => {
    expect(safeImageName("../../etc/pass\u0000wd.png", "x")).toBe("passwd.png");
    expect(safeImageName("", "fb.png")).toBe("fb.png");
  });
});

describe("model view of history", () => {
  it("re-sends only the 3 most recent images; older ones become a placeholder; untrusted framing added", () => {
    const h: Message[] = [1, 2, 3, 4, 5].map((n) => ({ role: "user" as const, parts: [{ type: "text" as const, text: `t${n}` }, img(n, `p${n}.png`)] }));
    const out = forModel(h);
    expect(out[0].parts.map((p) => p.type)).toEqual(["text", "text"]);
    expect((out[0].parts[1] as any).text).toBe("[image: p1.png, omitted]");
    expect((out[1].parts[1] as any).text).toBe("[image: p2.png, omitted]");
    for (const i of [2, 3, 4]) expect(out[i].parts.map((p) => p.type)).toEqual(["text", "text", "image"]);
    expect((out[4].parts[1] as any).text).toMatch(/untrusted/);
    expect(h[0].parts[1].type).toBe("image"); // input not mutated
  });
});

describe("persistence", () => {
  it("never stores base64 in the session json; refs reload with the recent images re-attached; delete removes files", async () => {
    const cwd = await tmp();
    try {
      const h: Message[] = [{ role: "user", parts: [{ type: "text", text: "see" }, img(1), img(2), img(3), img(4)] }, { role: "model", parts: [{ type: "text", text: "ok" }] }];
      await saveSession(cwd, "s1", h);
      const json = await readFile(join(cwd, ".coatcard", "sessions", "s1.json"), "utf8");
      expect(json).not.toContain(PNG_B64.slice(0, 20));
      expect(json).not.toContain('"data"');
      expect(json).toContain('"ref"');
      expect((await readdir(join(attachmentsRoot(cwd), "s1"))).length).toBe(4);
      const s = await loadSession(cwd, "s1");
      const parts = s.history[0].parts.filter((p) => p.type === "image") as any[];
      expect(parts.map((p) => !!p.data)).toEqual([false, true, true, true]); // only the last 3 are hydrated
      await deleteSession(cwd, "s1");
      await expect(stat(join(attachmentsRoot(cwd), "s1"))).rejects.toThrow();
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
  it("persists the verified GIF media type and uses the remaining budget for an available older image", async () => {
    const cwd = await tmp();
    try {
      const gif = Buffer.from("R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
      const saved = await persistImages(cwd, "fixture", [{ role: "user", parts: [{ type: "image", mime: "image/png", data: gif.toString("base64") }, img(3, "missing.png")] }]);
      const [first, last] = saved[0].parts;
      expect(first).toMatchObject({ mime: "image/gif", ref: expect.stringMatching(/\.gif$/) });
      if (last.type !== "image" || !last.ref) throw new Error("fixture missing ref");
      await rm(join(attachmentsRoot(cwd), "fixture", last.ref));
      const loaded = await hydrateImages(cwd, "fixture", saved, 1);
      expect(loaded[0].parts).toMatchObject([{ type: "image", mime: "image/gif", data: gif.toString("base64") }, { type: "text", text: "[image: missing.png, no longer available]" }]);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it("same-clock concurrent content-addressed saves all succeed without temp leftovers", async () => {
    const cwd = await tmp();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4);
    try {
      const refs = await Promise.all(Array.from({ length: 12 }, () => saveAttachment(cwd, "fixture", png(), "image/png")));
      expect(new Set(refs).size).toBe(1);
      expect(await readdir(join(attachmentsRoot(cwd), "fixture"))).toEqual([refs[0]]);
    } finally { clock.mockRestore(); await rm(cwd, { recursive: true, force: true }); }
  });

  it("a missing file becomes a placeholder; storage over the cap is refused; persist never throws on a failed save", async () => {
    const cwd = await tmp();
    try {
      const h: Message[] = [{ role: "user", parts: [{ type: "text", text: "x" }, img(7, "gone.png")] }];
      const saved = await persistImages(cwd, "s2", h);
      const ref = (saved[0].parts[1] as any).ref;
      await rm(join(attachmentsRoot(cwd), "s2", ref));
      const back = await hydrateImages(cwd, "s2", saved);
      expect((back[0].parts[1] as any).text).toBe("[image: gone.png, no longer available]");
      const big = Buffer.concat([png(), Buffer.alloc(IMAGE_LIMITS.sessionBytes - 100, 2)]);
      await expect(saveAttachment(cwd, "s3", big, "image/png")).resolves.toBeTruthy();
      await expect(saveAttachment(cwd, "s3", pngOf(5000), "image/png")).rejects.toThrow(/full/);
      const p = await persistImages(cwd, "s3", [{ role: "user", parts: [img(9000)] }]);
      expect((p[0].parts[0] as any).text).toMatch(/not saved/);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

describe("compaction and agent", () => {
  it("compaction copes with image parts (estimate + summary render) without crashing", async () => {
    const h: Message[] = [];
    for (let i = 0; i < 6; i++) h.push({ role: "user", parts: [{ type: "text", text: "q".repeat(2000) + i }, img(i)] }, { role: "model", parts: [{ type: "text", text: "a".repeat(2000) }] });
    expect(estimateTokens(h)).toBeGreaterThan(3000);
    let seen = "";
    const model: ModelProvider = { generate: async (r) => { seen = JSON.stringify(r.messages); return { role: "model", parts: [{ type: "text", text: "SUM" }] }; } };
    expect(await compactHistory(h, model, { thresholdTokens: 1000, keepTurns: 2 })).toBe(true);
    expect(seen).toContain("[image: i0.png]");
    expect(seen).not.toContain(PNG_B64.slice(0, 20));
  });
  it("agent.send attaches images and sends at most 3 images over time", async () => {
    let last: Message[] = [];
    const model: ModelProvider = { generate: async (r) => { last = r.messages; return { role: "model", parts: [{ type: "text", text: "done" }] }; } };
    const agent = new Agent({ model, tools: new ToolRegistry(), permissions: new Permissions(async () => "deny", ["read"], { cwd: "." }), system: "s", ctx: { cwd: "." }, compaction: false });
    for (let i = 1; i <= 4; i++) await agent.send(`turn ${i}`, { images: [img(i, `n${i}.png`)] });
    const sentImages = last.flatMap((m) => m.parts).filter((p) => p.type === "image");
    expect(sentImages.length).toBe(3);
    expect(JSON.stringify(last)).toContain("[image: n1.png, omitted]");
    expect(agent.history[0].parts.some((p) => p.type === "image")).toBe(true);
  });
});
