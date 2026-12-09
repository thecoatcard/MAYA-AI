import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, MAX_IMAGES, MAX_SIDE, MAX_TOTAL_BYTES, canonicalMime, clipboardFiles, fitSize, formatBytes, imageFiles, isImageMime, keepDownscaled, okImages, outputMime, pasteAction, pastedName, reduceTray, rejectReason, shouldDownscale, sizeReason, toWire, totalBytes, type PendingImage } from "./images.js";
import { normalizeImages } from "../hooks/useChat.js";

const file = (name: string, type: string, size = 10) => ({ name, type, size }) as unknown as File;
const item = (id: string, bytes = 1000, extra: Partial<PendingImage> = {}): PendingImage => ({ id, name: `${id}.png`, mime: "image/png", bytes, dataBase64: "QUJD", ...extra });

describe("limits mirror the backend", () => {
  it("5 MB each, 4 per message, 12 MB total, 2048 px", () => {
    expect([MAX_IMAGE_BYTES, MAX_IMAGES, MAX_TOTAL_BYTES, MAX_SIDE]).toEqual([5 * 1024 * 1024, 4, 12 * 1024 * 1024, 2048]);
  });
  it("accepts png/jpeg/webp/gif only, case insensitive, jpg aliases", () => {
    for (const m of ["image/png", "image/jpeg", "image/webp", "image/gif", "IMAGE/PNG"]) expect(isImageMime(m)).toBe(true);
    for (const m of ["image/svg+xml", "image/bmp", "text/plain", "", undefined, 3]) expect(isImageMime(m)).toBe(false);
    expect(canonicalMime("image/jpg")).toBe("image/jpeg");
    expect(isImageMime(canonicalMime("image/JPG"))).toBe(true);
  });
});

describe("validation", () => {
  it("rejects unsupported types with a readable reason", () => {
    expect(rejectReason(file("a.svg", "image/svg+xml"), [])).toMatch(/a\.svg is not a supported image/);
    expect(rejectReason(file("notes.txt", "text/plain"), [])).toMatch(/not a supported image/);
    expect(rejectReason(file("ok.png", "image/png"), [])).toBeNull();
  });
  it("counts only good items towards the 4 image limit", () => {
    const four = [item("a"), item("b"), item("c"), item("d")];
    expect(rejectReason(file("e.png", "image/png"), four)).toMatch(/up to 4 images/);
    const withError = [item("a"), item("b"), item("c"), { id: "x", name: "x", mime: "image/png", bytes: 1, error: "bad" } as PendingImage];
    expect(rejectReason(file("e.png", "image/png"), withError)).toBeNull();
  });
  it("size rules use the final byte count", () => {
    expect(sizeReason("big.png", MAX_IMAGE_BYTES + 1, [])).toMatch(/limit is 5\.0 MB per image/);
    expect(sizeReason("ok.png", MAX_IMAGE_BYTES, [])).toBeNull();
    const cur = [item("a", 5 * 1024 * 1024), item("b", 5 * 1024 * 1024)];
    expect(sizeReason("c.png", 3 * 1024 * 1024, cur)).toMatch(/12\.0 MB limit per message/);
    expect(sizeReason("c.png", 2 * 1024 * 1024, cur)).toBeNull();
    expect(totalBytes([...cur, { ...item("e"), error: "no" }])).toBe(10 * 1024 * 1024); // errors are not counted
  });
  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(300 * 1024)).toBe("300 KB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatBytes(-1)).toBe("");
  });
});

describe("downscale decision", () => {
  it("only large pictures are scaled, keeping the aspect ratio, never up", () => {
    expect(fitSize(1000, 800)).toEqual({ w: 1000, h: 800, scaled: false });
    expect(fitSize(2048, 100)).toEqual({ w: 2048, h: 100, scaled: false });
    expect(fitSize(4096, 2048)).toEqual({ w: 2048, h: 1024, scaled: true });
    expect(fitSize(1000, 5000)).toEqual({ w: 410, h: 2048, scaled: true });
    expect(fitSize(0, 0).scaled).toBe(false);
  });
  it("GIFs are left alone (a canvas would flatten the animation)", () => {
    expect(shouldDownscale("image/gif", 5000, 5000)).toBe(false);
    expect(shouldDownscale("image/png", 5000, 5000)).toBe(true);
    expect(shouldDownscale("image/jpeg", 2048, 2048)).toBe(false);
  });
  it("keeps the re-encoded bytes only when they are smaller", () => {
    expect(keepDownscaled(1000, 600)).toBe(true);
    expect(keepDownscaled(1000, 1000)).toBe(false);
    expect(keepDownscaled(1000, 1400)).toBe(false);
    expect(keepDownscaled(1000, 0)).toBe(false);
  });
  it("PNG stays PNG, JPEG stays JPEG, webp stays webp", () => {
    expect(outputMime("image/png")).toBe("image/png");
    expect(outputMime("image/jpeg")).toBe("image/jpeg");
    expect(outputMime("image/jpg")).toBe("image/jpeg");
    expect(outputMime("image/webp")).toBe("image/webp");
  });
});

describe("paste handling", () => {
  it("a picture-only clipboard becomes attachments; text always wins", () => {
    const png = file("image.png", "image/png");
    expect(pasteAction({ files: [png], hasText: false })).toBe("images");
    expect(pasteAction({ files: [png], hasText: true })).toBe("text"); // e.g. copied from a spreadsheet: text AND a picture
    expect(pasteAction({ files: [], hasText: true })).toBe("text");
    expect(pasteAction({ files: [], hasText: false })).toBe("text"); // nothing to do: the browser decides
    expect(pasteAction({ files: [file("a.zip", "application/zip")], hasText: false })).toBe("unsupported");
  });
  it("names pasted pictures (browsers call every one image.png)", () => {
    expect(pastedName("image.png", "image/png", 3)).toBe("pasted-image-3.png");
    expect(pastedName("", "image/jpeg", 1)).toBe("pasted-image-1.jpg");
    expect(pastedName("holiday.jpg", "image/jpeg", 1)).toBe("holiday.jpg");
  });
  it("finds the image files in a payload and reads files or items", () => {
    expect(imageFiles([file("a.png", "image/png"), file("b.txt", "text/plain")]).map((f) => f.name)).toEqual(["a.png"]);
    const png = file("a.png", "image/png");
    expect(clipboardFiles({ files: [png], items: [] } as unknown as DataTransfer)).toEqual([png]);
    expect(clipboardFiles({ files: [], items: [{ kind: "file", getAsFile: () => png }, { kind: "string", getAsFile: () => null }] } as unknown as DataTransfer)).toEqual([png]);
    expect(clipboardFiles(null)).toEqual([]);
  });
});

describe("tray reducer and wire format", () => {
  it("adds (no duplicates), removes and clears", () => {
    let s: PendingImage[] = [];
    s = reduceTray(s, { type: "add", item: item("a") });
    s = reduceTray(s, { type: "add", item: item("a") });
    s = reduceTray(s, { type: "add", item: item("b") });
    expect(s.map((x) => x.id)).toEqual(["a", "b"]);
    expect(reduceTray(s, { type: "remove", id: "a" }).map((x) => x.id)).toEqual(["b"]);
    expect(reduceTray(s, { type: "clear" })).toEqual([]);
  });
  it("only good items are sent", () => {
    const list = [item("a"), { id: "e", name: "e.png", mime: "image/png", bytes: 5, error: "too big" } as PendingImage, item("b")];
    expect(okImages(list)).toHaveLength(2);
    expect(toWire(list)).toEqual([{ name: "a.png", mime: "image/png", dataBase64: "QUJD" }, { name: "b.png", mime: "image/png", dataBase64: "QUJD" }]);
  });
});

describe("backend image references", () => {
  it("keeps well-formed references and drops the rest", () => {
    expect(normalizeImages([{ id: "ab.png", name: "x.png", mime: "image/png", bytes: 3 }, { name: "no id" }, null, 5])).toEqual([{ id: "ab.png", name: "x.png", mime: "image/png", bytes: 3 }]);
    expect(normalizeImages(undefined)).toEqual([]);
    expect(normalizeImages("nope")).toEqual([]);
  });
});
