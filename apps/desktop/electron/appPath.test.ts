import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore plain ESM module
import { resolveAppFile } from "./appPath.mjs";

let root: string, dist: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cc-app-"));
  dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html>");
  writeFileSync(join(dist, "assets", "a.js"), "1");
  writeFileSync(join(root, "secret.txt"), "s");
  writeFileSync(join(root, "dist-evil.txt"), "s");
  try { symlinkSync(root, join(dist, "up"), "junction"); } catch { /* ignore */ }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("app:// path resolution", () => {
  it("serves files inside dist", () => {
    expect(resolveAppFile(dist, "app://coatcard/")).toMatch(/index\.html$/);
    expect(resolveAppFile(dist, "app://coatcard/assets/a.js")).toMatch(/a\.js$/);
  });
  it("refuses traversal in every encoding", () => {
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%5csecret.txt", "/assets\..\..\secret.txt", "/index.html%00.js", "/C:/Windows/win.ini", "//secret.txt", "/../dist-evil.txt"]) {
      expect(resolveAppFile(dist, "app://coatcard" + p), p).toBeNull();
    }
  });
  it("refuses wrong host, scheme, missing files, directories and link escapes", () => {
    expect(resolveAppFile(dist, "app://evil/index.html")).toBeNull();
    expect(resolveAppFile(dist, "file:///etc/passwd")).toBeNull();
    expect(resolveAppFile(dist, "app://coatcard/nope.js")).toBeNull();
    expect(resolveAppFile(dist, "app://coatcard/assets")).toBeNull();
    expect(resolveAppFile(dist, "app://coatcard/up/secret.txt")).toBeNull();
  });
});
