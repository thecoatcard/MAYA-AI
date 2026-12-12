import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteArtifact, previewArtifact, renameArtifact, revealArtifact, validateName } from "./artifactOps.js";

const dirs: string[] = [];
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "cc-art-")); dirs.push(d); return d; };
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

describe("validateName", () => {
  it("accepts normal names and rejects separators, reserved, protected, long, trailing dot", () => {
    expect(validateName("  report v2.docx ")).toBe("report v2.docx");
    for (const bad of ["", "   ", "a/b", "a\\b", "..", ".", "C:x", "a*b", "nul", "CON.txt", "com1.md", "lpt9", ".env", ".env.local", ".git", ".coatcard", "x.", "a\u0000b", "x".repeat(121)]) {
      expect(() => validateName(bad), JSON.stringify(bad)).toThrow();
    }
    expect(() => validateName(5 as any)).toThrow();
  });
});

describe("renameArtifact", () => {
  it("serializes two renames targeting the same path without losing either file", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.md"), "first");
    await writeFile(join(cwd, "b.md"), "second");
    const results = await Promise.allSettled(["a.md", "b.md"].map(n => renameArtifact(cwd, n, "shared.md")));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const names = await readdir(cwd);
    const contents = await Promise.all(names.map(n => readFile(join(cwd, n), "utf8")));
    expect(contents.sort()).toEqual(["first", "second"]);
  });

  it("refuses redirected trash folders and keeps the user's file in place", async () => {
    const cwd = await tmp(), outside = await tmp();
    await writeFile(join(cwd, "safe.md"), "keep");
    await symlink(outside, join(cwd, ".coatcard"), process.platform === "win32" ? "junction" : "dir");
    await expect(deleteArtifact(cwd, "safe.md")).rejects.toThrow(/linked/);
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(cwd, "safe.md"), "utf8")).toBe("keep");
  });

  it("retains unrelated files and prunes only confirmed pairs, including JSON files", async () => {
    const cwd = await tmp();
    const trash = join(cwd, ".coatcard", "trash");
    await mkdir(trash, { recursive: true });
    await writeFile(join(trash, "000-preserve.txt"), "mine");
    const oldest = "2025-01-01T00-00-00-000Z__item.json";
    for (let start = 0; start < 200; start += 20) {
      await Promise.all(Array.from({ length: 20 }, async (_, i) => {
        const deletedAt = new Date(Date.UTC(2025, 0, 1, 0, start + i)).toISOString();
        const name = deletedAt.replace(/[:.]/g, "-") + "__item.json";
        await writeFile(join(trash, name), "{}");
        await writeFile(join(trash, name + ".json"), JSON.stringify({ original: "item.json", deletedAt }));
      }));
    }
    await writeFile(join(cwd, "new.md"), "new");
    await deleteArtifact(cwd, "new.md", new Date("2026-01-01"));
    expect(existsSync(join(trash, oldest))).toBe(false);
    expect(existsSync(join(trash, oldest + ".json"))).toBe(false);
    expect(await readFile(join(trash, "000-preserve.txt"), "utf8")).toBe("mine");
    expect(await readdir(trash)).toHaveLength(401);
  });
  it("renames on disk, returns the new relative path, keeps the folder", async () => {
    const cwd = await tmp();
    await mkdir(join(cwd, "outputs"));
    await writeFile(join(cwd, "outputs", "a.md"), "hi");
    const r = await renameArtifact(cwd, "outputs/a.md", "b.md");
    expect(r).toEqual({ path: "outputs/b.md", name: "b.md" });
    expect(existsSync(join(cwd, "outputs", "a.md"))).toBe(false);
    expect(await readFile(join(cwd, "outputs", "b.md"), "utf8")).toBe("hi");
  });
  it("refuses to overwrite, same name, missing file, directories", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.md"), "A");
    await writeFile(join(cwd, "b.md"), "B");
    await mkdir(join(cwd, "dir"));
    await expect(renameArtifact(cwd, "a.md", "b.md")).rejects.toThrow(/already exists/);
    expect(await readFile(join(cwd, "b.md"), "utf8")).toBe("B");
    await expect(renameArtifact(cwd, "a.md", "a.md")).rejects.toThrow(/same/);
    await expect(renameArtifact(cwd, "nope.md", "x.md")).rejects.toThrow();
    await expect(renameArtifact(cwd, "dir", "x")).rejects.toThrow(/regular file/);
  });
  it("blocks traversal, absolute paths outside, protected locations and .env", async () => {
    const cwd = await tmp();
    const outside = await tmp();
    await writeFile(join(outside, "x.txt"), "x");
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, ".git", "config"), "c");
    await mkdir(join(cwd, ".coatcard"));
    await writeFile(join(cwd, ".coatcard", "tasks.json"), "{}");
    await writeFile(join(cwd, ".env"), "SECRET=1");
    await writeFile(join(cwd, ".env.local"), "SECRET=1");
    for (const p of ["../x.txt", join(outside, "x.txt"), ".git/config", ".coatcard/tasks.json", ".env", ".env.local", "a\0b"]) {
      await expect(renameArtifact(cwd, p, "ok.txt"), p).rejects.toThrow();
      await expect(deleteArtifact(cwd, p), p).rejects.toThrow();
      await expect(previewArtifact(cwd, p), p).rejects.toThrow();
    }
    expect(existsSync(join(outside, "x.txt"))).toBe(true);
    expect(existsSync(join(cwd, ".env"))).toBe(true);
  });
  it("refuses links (file link and link that escapes)", async () => {
    const cwd = await tmp();
    const outside = await tmp();
    await writeFile(join(outside, "secret.txt"), "s");
    await writeFile(join(cwd, "real.txt"), "r");
    try {
      await symlink(join(outside, "secret.txt"), join(cwd, "escape.txt"), "file");
      await symlink(join(cwd, "real.txt"), join(cwd, "inner.txt"), "file");
    } catch { return; } // symlinks not permitted on this machine
    await expect(renameArtifact(cwd, "escape.txt", "x.txt")).rejects.toThrow();
    await expect(renameArtifact(cwd, "inner.txt", "x.txt")).rejects.toThrow(/link/);
    await expect(deleteArtifact(cwd, "escape.txt")).rejects.toThrow();
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
  });
  it("updates the artifact index", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.md"), "A");
    await mkdir(join(cwd, ".coatcard"));
    await writeFile(join(cwd, ".coatcard", "artifacts.json"), JSON.stringify({ items: [{ path: "a.md", at: "2020-01-01T00:00:00Z" }] }));
    await renameArtifact(cwd, "a.md", "z.md");
    expect(JSON.parse(await readFile(join(cwd, ".coatcard", "artifacts.json"), "utf8")).items[0].path).toBe("z.md");
    await deleteArtifact(cwd, "z.md");
    expect(JSON.parse(await readFile(join(cwd, ".coatcard", "artifacts.json"), "utf8")).items).toEqual([]);
  });
});

describe("deleteArtifact", () => {
  it("moves into .coatcard/trash with a timestamp and a restore note, never unlinks", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.md"), "keep me");
    const r = await deleteArtifact(cwd, "a.md", new Date("2026-01-02T03:04:05.678Z"));
    expect(r.method).toBe("coatcard-trash");
    expect(r.trashPath).toBe(".coatcard/trash/2026-01-02T03-04-05-678Z__a.md");
    expect(existsSync(join(cwd, "a.md"))).toBe(false);
    expect(await readFile(join(cwd, r.trashPath), "utf8")).toBe("keep me");
    expect(JSON.parse(await readFile(join(cwd, `${r.trashPath}.json`), "utf8")).original).toBe("a.md");
    // same name twice in the same instant does not collide
    await writeFile(join(cwd, "a.md"), "again");
    const r2 = await deleteArtifact(cwd, "a.md", new Date("2026-01-02T03:04:05.678Z"));
    expect(r2.trashPath).not.toBe(r.trashPath);
    expect((await readdir(join(cwd, ".coatcard", "trash"))).filter((n) => !n.endsWith(".json")).length).toBe(2);
    // trashed files are protected from further operations
    await expect(deleteArtifact(cwd, r.trashPath)).rejects.toThrow();
  });
});

describe("previewArtifact / revealArtifact", () => {
  it("previews small text (redacted, truncated), images as data URLs, refuses binary/unknown/big", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "n.md"), "key AIzaSyA1234567890abcdefghijklmnopqrstuv end");
    await writeFile(join(cwd, "big.txt"), "x".repeat(70 * 1024));
    await writeFile(join(cwd, "bin.txt"), Buffer.from([65, 0, 66]));
    await writeFile(join(cwd, "p.png"), Buffer.from([137, 80, 78, 71]));
    await writeFile(join(cwd, "d.docx"), "zip");
    await writeFile(join(cwd, "huge.png"), Buffer.alloc(2 * 1024 * 1024 + 1));
    const t: any = await previewArtifact(cwd, "n.md");
    expect(t).toMatchObject({ kind: "text", truncated: false });
    expect(t.text).not.toContain("AIzaSy");
    expect(await previewArtifact(cwd, "big.txt")).toMatchObject({ kind: "text", truncated: true });
    expect(((await previewArtifact(cwd, "big.txt")) as any).text.length).toBe(64 * 1024);
    expect(await previewArtifact(cwd, "bin.txt")).toMatchObject({ kind: "unsupported" });
    expect(await previewArtifact(cwd, "p.png")).toMatchObject({ kind: "image", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw==" });
    expect(await previewArtifact(cwd, "d.docx")).toMatchObject({ kind: "unsupported" });
    expect(await previewArtifact(cwd, "huge.png")).toMatchObject({ kind: "unsupported" });
  });
  it("reveal returns the validated absolute path", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.md"), "A");
    const r = await revealArtifact(cwd, "a.md");
    expect(r.path).toBe("a.md");
    expect(r.absPath.endsWith("a.md")).toBe(true);
    await expect(revealArtifact(cwd, "../a.md")).rejects.toThrow();
  });
});
