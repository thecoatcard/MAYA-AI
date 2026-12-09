import { describe, expect, it, vi } from "vitest";
import { createAttachmentCache } from "./attachmentCache.js";
import { appendToDraft, insertIntoComposer, registerComposerInsert } from "./composerBus.js";

const blob = (n = 1) => ({ size: n, type: "image/png" }) as unknown as Blob;
function setup(max = 3) {
  let n = 0;
  const revoked: string[] = [];
  const ops = { create: () => `blob:${++n}`, revoke: (u: string) => { revoked.push(u); } };
  const cache = createAttachmentCache({ max, ops, decode: () => blob(5) });
  const tp = { request: vi.fn(async (_m: string, p: any) => ({ id: p.id, mime: "image/png", bytes: 5, dataBase64: "QUJD" })) } as any;
  return { cache, tp, revoked };
}

describe("attachment thumbnail cache (LRU)", () => {
  it("fetches once and serves repeats from memory", async () => {
    const { cache, tp } = setup();
    const a = await cache.get(tp, "a.png");
    const b = await cache.get(tp, "a.png");
    expect(a.url).toBe(b.url);
    expect(tp.request).toHaveBeenCalledTimes(1);
    expect(tp.request).toHaveBeenCalledWith("attachments.get", { id: "a.png" });
  });
  it("shares one request between simultaneous callers", async () => {
    const { cache, tp } = setup();
    await Promise.all([cache.get(tp, "a.png"), cache.get(tp, "a.png"), cache.get(tp, "a.png")]);
    expect(tp.request).toHaveBeenCalledTimes(1);
  });
  it("evicts the least recently used picture and revokes its object URL", async () => {
    const { cache, tp, revoked } = setup(3);
    const a = await cache.get(tp, "a"); await cache.get(tp, "b"); await cache.get(tp, "c");
    cache.peek("a"); // a is now the most recent
    await cache.get(tp, "d"); // evicts b
    expect(cache.ids()).toEqual(["c", "a", "d"]);
    expect(revoked).toHaveLength(1);
    expect(revoked).not.toContain(a.url);
    expect(cache.size()).toBe(3);
  });
  it("never evicts a picture that is still on screen (pinned)", async () => {
    const { cache, tp, revoked } = setup(2);
    await cache.get(tp, "a"); cache.pin("a");
    await cache.get(tp, "b"); await cache.get(tp, "c"); await cache.get(tp, "d");
    expect(cache.ids()).toContain("a");
    cache.unpin("a");
    expect(cache.size()).toBeLessThanOrEqual(2);
    expect(revoked.length).toBeGreaterThan(0);
  });
  it("clear revokes everything; errors are not cached", async () => {
    const { cache, tp, revoked } = setup();
    await cache.get(tp, "a"); await cache.get(tp, "b");
    cache.clear();
    expect(revoked).toHaveLength(2);
    expect(cache.size()).toBe(0);
    const bad = { request: vi.fn().mockRejectedValueOnce(new Error("Attachment not found.")).mockResolvedValue({ id: "z", mime: "image/png", bytes: 1, dataBase64: "QQ==" }) } as any;
    await expect(cache.get(bad, "z")).rejects.toThrow("not found");
    expect((await cache.get(bad, "z")).url).toMatch(/^blob:/); // a later try works
  });
  it("a malformed answer is an error", async () => {
    const { cache } = setup();
    await expect(cache.get({ request: async () => ({}) } as any, "q")).rejects.toThrow(/not available/);
  });
  it("seed stores a local picture under its backend id", () => {
    const { cache } = setup();
    const e = cache.seed("hash.png", blob(7));
    expect(cache.peek("hash.png")).toBe(e);
    expect(cache.seed("hash.png", blob(7))).toBe(e);
  });
});

describe("composer bus (Save to folder -> insert @mention)", () => {
  it("the newest composer gets the text; a composer can decline", () => {
    const got: string[] = [];
    const off1 = registerComposerInsert((t) => { got.push("chat:" + t); return true; });
    const off2 = registerComposerInsert((t) => { got.push("tasks:" + t); return true; });
    expect(insertIntoComposer("@a.png")).toBe(true);
    expect(got).toEqual(["tasks:@a.png"]);
    off2();
    insertIntoComposer("@b.png");
    expect(got.at(-1)).toBe("chat:@b.png");
    off1();
    expect(insertIntoComposer("@c.png")).toBe(false);
  });
  it("appends with sensible spacing", () => {
    expect(appendToDraft("", "@a.png")).toBe("@a.png ");
    expect(appendToDraft("look at", "@a.png")).toBe("look at @a.png ");
    expect(appendToDraft("look at ", "@a.png")).toBe("look at @a.png ");
  });
});
