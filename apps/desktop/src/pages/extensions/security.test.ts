import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { maskedSecret, redactMcpDetail } from "./security.js";

const srcRoot = join(__dirname, "..", "..");
const rendererFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? rendererFiles(p) : /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });

describe("renderer bundle safety", () => {
  it("never imports Node-only workspace packages (they pull node:fs into the browser and crash the page)", () => {
    const bad = rendererFiles(srcRoot).filter((f) => /from\s+["']@coatcard\/(core|tools-|mcp|rag|voice|models)/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
});

describe("maskedSecret", () => {
  it("never returns the configured value", () => {
    const secret = "token-that-must-not-render";
    expect(maskedSecret(secret)).toBe("••••••••");
    expect(maskedSecret(secret)).not.toContain(secret);
  });

  it("uses the same mask when a value is empty", () => {
    expect(maskedSecret("")).toBe("••••••••");
  });

  it("redacts token-like errors while leaving command text readable", () => {
    expect(redactMcpDetail("spawn failed: Bearer abcdefghijklmnop1234")).toBe("spawn failed: Bearer [REDACTED]");
    expect(redactMcpDetail("node ./server.js --stdio")).toBe("node ./server.js --stdio");
  });
});
