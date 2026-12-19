import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error plain ESM helper without types
import { classifyOpen, classifyExternalUrl, NEVER_OPEN_EXT, OPENABLE_EXT } from "./openPolicy.mjs";
// @ts-expect-error plain ESM helper without types
import { sanitizeState, DEFAULT_STATE, MIN_WIDTH, MIN_HEIGHT } from "./windowState.mjs";

const dirs: string[] = [];
const tmp = async () => { const d = await mkdtemp(path.join(tmpdir(), "cc-open-")); dirs.push(d); return d; };
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

describe("classifyOpen", () => {
  it("opens inert docs inside the workspace, reveals everything executable", async () => {
    const ws = await tmp();
    await mkdir(path.join(ws, "outputs"));
    for (const f of ["outputs/a.pptx", "x.pdf", "run.exe", "a.bat", "b.cmd", "c.ps1", "d.msi", "e.lnk", "f.js", "g.vbs", "h.html", "i.svg", "noext", "m.docm", "z.xyz"]) await writeFile(path.join(ws, f), "x");
    expect(classifyOpen(ws, "outputs/a.pptx").action).toBe("open");
    expect(classifyOpen(ws, "x.pdf").action).toBe("open");
    expect(classifyOpen(ws, path.join(ws, "x.pdf")).action).toBe("open"); // absolute inside is fine
    expect(classifyOpen(ws, "outputs").action).toBe("open"); // folder
    for (const f of ["run.exe", "a.bat", "b.cmd", "c.ps1", "d.msi", "e.lnk", "f.js", "g.vbs", "h.html", "i.svg", "noext", "m.docm", "z.xyz"]) expect(classifyOpen(ws, f).action, f).toBe("reveal");
    expect([...NEVER_OPEN_EXT].filter((e) => OPENABLE_EXT.has(e))).toEqual([]);
  });

  it("refuses paths outside the workspace, missing paths, NUL and oversized input", async () => {
    const ws = await tmp();
    const outside = await tmp();
    await writeFile(path.join(outside, "o.pdf"), "x");
    expect(() => classifyOpen(ws, path.join(outside, "o.pdf"))).toThrow(/outside/);
    expect(() => classifyOpen(ws, `..${path.sep}${path.basename(outside)}${path.sep}o.pdf`)).toThrow(/outside/);
    expect(() => classifyOpen(ws, "missing.pdf")).toThrow();
    expect(() => classifyOpen(ws, "a\0.pdf")).toThrow(/bad path/);
    expect(() => classifyOpen(ws, "x".repeat(5000))).toThrow(/bad path/);
    expect(() => classifyOpen(ws, "")).toThrow(/bad path/);
    expect(() => classifyOpen("", "a")).toThrow();
    // sibling folder sharing the workspace name as a prefix must not pass
    const sib = ws + "-evil";
    await mkdir(sib); dirs.push(sib);
    await writeFile(path.join(sib, "s.pdf"), "x");
    expect(() => classifyOpen(ws, path.join(sib, "s.pdf"))).toThrow(/outside/);
    if (process.platform === "win32") expect(() => classifyOpen(ws, "x.pdf:evil")).toThrow();
  });

  it("follows links: a junction/symlink pointing outside is refused", async () => {
    const ws = await tmp();
    const outside = await tmp();
    await writeFile(path.join(outside, "o.pdf"), "x");
    try { await symlink(outside, path.join(ws, "link"), "junction"); } catch { return; }
    expect(() => classifyOpen(ws, "link/o.pdf")).toThrow(/outside/);
  });
});

describe("sanitizeState", () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  it("defaults, clamps to the minimum size, drops off-screen positions", () => {
    expect(sanitizeState(null, displays)).toEqual(DEFAULT_STATE);
    expect(sanitizeState("junk", displays)).toEqual(DEFAULT_STATE);
    const small = sanitizeState({ width: 100, height: 50, x: 10, y: 20 }, displays);
    expect(small).toMatchObject({ width: MIN_WIDTH, height: MIN_HEIGHT, x: 10, y: 20 });
    expect(sanitizeState({ width: 1000, height: 700, x: 5000, y: 5000 }, displays).x).toBeUndefined();
    expect(sanitizeState({ width: NaN, height: "x", x: "1", y: 2 }, displays)).toEqual(DEFAULT_STATE);
    expect(sanitizeState({ width: 1000, height: 700, maximized: true }, displays).maximized).toBe(true);
    expect(sanitizeState({ width: 99999, height: 99999 }, displays)).toMatchObject({ width: 1920, height: 1080 });
    expect(sanitizeState({ width: 99999, height: 99999 }, [])).toMatchObject({ width: 10000, height: 10000 });
  });
});

describe("classifyExternalUrl", () => {
  it("allows http, https and mailto", () => {
    expect(classifyExternalUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(classifyExternalUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    expect(classifyExternalUrl("mailto:a@b.com?subject=Hi")).toBe("mailto:a@b.com?subject=Hi");
  });
  it("refuses other schemes, credentials, junk, control chars and oversized input", () => {
    for (const u of ["file:///C:/Windows/System32/cmd.exe", "javascript:alert(1)", "data:text/html,x", "vbscript:x", "ms-msdt:/id", "tel:123", "ftp://x.com", "app://coatcard/x", "blob:https://x.com/1"]) expect(() => classifyExternalUrl(u), u).toThrow();
    expect(() => classifyExternalUrl("https://user:pw@example.com/")).toThrow(/credentials/);
    expect(() => classifyExternalUrl("https://user@example.com/")).toThrow(/credentials/);
    expect(() => classifyExternalUrl("not a url")).toThrow();
    expect(() => classifyExternalUrl("https://a.com/\u0000")).toThrow();
    expect(() => classifyExternalUrl("https://a.com/\r\nx")).toThrow();
    expect(() => classifyExternalUrl("https://a.com/a b")).toThrow();
    expect(() => classifyExternalUrl("https://a.com/" + "x".repeat(3000))).toThrow();
    for (const bad of ["", null, undefined, 5, {}]) expect(() => classifyExternalUrl(bad as any)).toThrow();
  });
});
