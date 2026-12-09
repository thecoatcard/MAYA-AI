import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, utimes, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fsTools } from "./index.js";

const tool = (n: string) => fsTools.find((t) => t.name === n)!;
let root: string, cwd: string;
const run = (n: string, args: any) => tool(n).run(args, { cwd });

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cc-files-")));
  cwd = join(root, "w");
  await mkdir(join(cwd, "src", "deep"), { recursive: true });
  await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(cwd, "dist"), { recursive: true });
  await mkdir(join(cwd, "ignored"), { recursive: true });
  await writeFile(join(cwd, "numbers.txt"), Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"));
  await writeFile(join(cwd, "src", "a.ts"), "export const foo = 1;\nexport const Bar = 2;\n");
  await writeFile(join(cwd, "src", "deep", "b.ts"), "// FOO here\nconst foo = 3;\n");
  await writeFile(join(cwd, "src", "c.md"), "foo in markdown\n");
  await writeFile(join(cwd, "node_modules", "pkg", "x.js"), "foo in node_modules\n");
  await writeFile(join(cwd, "dist", "out.js"), "foo in dist\n");
  await writeFile(join(cwd, "ignored", "z.txt"), "foo ignored by gitignore\n");
  await writeFile(join(cwd, ".gitignore"), "ignored/\n*.log\n");
  await writeFile(join(cwd, "app.log"), "foo in log\n");
  await writeFile(join(cwd, "secrets.env"), "KEY=AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345\nfoo\n");
  await writeFile(join(cwd, "bin.dat"), Buffer.from([102, 111, 111, 0, 1]));
  // mtime ordering for glob
  await utimes(join(cwd, "src", "a.ts"), new Date(2020, 0, 1), new Date(2020, 0, 1));
  await utimes(join(cwd, "src", "deep", "b.ts"), new Date(2024, 0, 1), new Date(2024, 0, 1));
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe("read_file ranges", () => {
  it("reads offset/limit with a continuation hint", async () => {
    const r = await run("read_file", { path: "numbers.txt", offset: 10, limit: 3 });
    expect(r).toContain("line 10\nline 11\nline 12");
    expect(r).not.toContain("line 13");
    expect(r).toMatch(/\[lines 10-12 of 100; continue with offset=13\]/);
  });
  it("supports line numbers and reading to the end", async () => {
    const r = await run("read_file", { path: "numbers.txt", offset: 99, line_numbers: true });
    expect(r).toContain("99\tline 99\n100\tline 100");
    expect(r).toMatch(/\[lines 99-100 of 100\]/);
  });
  it("handles offsets beyond the end and still refuses binary", async () => {
    expect(await run("read_file", { path: "numbers.txt", offset: 500 })).toMatch(/beyond the end/);
    await expect(run("read_file", { path: "bin.dat", offset: 1 })).rejects.toThrow(/Binary/);
  });
  it("denies secret paths and stays inside the workspace", async () => {
    await expect(run("read_file", { path: "secrets.env", offset: 1, limit: 1 })).rejects.toThrow(/Ask the user for the specific non-secret value/);
    try {
      await symlink(join(cwd, "secrets.env"), join(cwd, "innocent.txt"), "file");
      await expect(run("read_file", { path: "innocent.txt" })).rejects.toThrow(/secrets and cannot be read/);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM" && (e as NodeJS.ErrnoException).code !== "EACCES") throw e;
    }
    await expect(run("read_file", { path: "../x", offset: 1 })).rejects.toThrow(/escapes/);
  });
  it("truncation note points at offset/limit", async () => {
    await writeFile(join(cwd, "big.txt"), "a".repeat(600_000));
    expect(await run("read_file", { path: "big.txt" })).toMatch(/offset\/limit/);
  });
});

describe("glob", () => {
  it("supports ** and returns relative paths sorted by mtime (newest first)", async () => {
    const r = (await run("glob", { pattern: "src/**/*.ts" })).split("\n");
    expect(r).toEqual(["src/deep/b.ts", "src/a.ts"]);
  });
  it("skips node_modules", async () => {
    expect(await run("glob", { pattern: "**/*.js" })).not.toMatch(/node_modules/);
  });
});

describe("grep", () => {
  it("finds matches as path:line: text and skips node_modules, dist, .gitignore'd and binary files", async () => {
    const r = await run("grep", { pattern: "foo" });
    expect(r).toContain("src/a.ts:1: export const foo = 1;");
    expect(r).toContain("src/c.md:1: foo in markdown");
    expect(r).not.toMatch(/node_modules|dist\/|ignored\/|app\.log|bin\.dat/);
  });
  it("honours ignore_case, glob and path", async () => {
    const ci = await run("grep", { pattern: "foo", ignore_case: true, glob: "*.ts" });
    expect(ci).toContain("src/deep/b.ts:1: // FOO here");
    expect(ci).not.toContain("c.md");
    const scoped = await run("grep", { pattern: "foo", path: "src/deep" });
    expect(scoped).toContain("src/deep/b.ts:2");
    expect(scoped).not.toContain("src/a.ts");
    const single = await run("grep", { pattern: "Bar", path: "src/a.ts" });
    expect(single).toContain("src/a.ts:2: export const Bar = 2;");
    expect(await run("grep", { pattern: "src/**/*.md".replace(/\W/g, "x"), glob: "src/**/*.md" })).toMatch(/no matches/);
    expect(await run("grep", { pattern: "foo", glob: "src/**/*.md" })).toContain("src/c.md");
  });
  it("caps results", async () => {
    await mkdir(join(cwd, "many"), { recursive: true });
    await writeFile(join(cwd, "many", "m.txt"), Array.from({ length: 50 }, () => "needle").join("\n"));
    const r = await run("grep", { pattern: "needle", max_results: 5 });
    expect(r.split("\n").filter((l) => l.includes("m.txt:")).length).toBe(5);
    expect(r).toMatch(/max_results/);
  });
  it("validates the regex and rejects catastrophic shapes", async () => {
    await expect(run("grep", { pattern: "(" })).rejects.toThrow(/Invalid regex/);
    await expect(run("grep", { pattern: "(a+)+$" })).rejects.toThrow(/nested quantifiers/);
    await expect(run("grep", { pattern: "x".repeat(600) })).rejects.toThrow(/too long/);
  });
  it("interrupts a slow regex with a time limit", async () => {
    await writeFile(join(cwd, "slow.txt"), "a".repeat(40) + "!\n");
    await expect(run("grep", { pattern: "^(?:a|aa)*$|^(?:[a-z]|[a-z][a-z])+X", path: "slow.txt" })).rejects.toThrow(/too slow/);
  }, 20_000);
  it("redacts secrets and refuses paths outside the workspace", async () => {
    expect(await run("grep", { pattern: "KEY=" })).not.toMatch(/AIza/);
    await expect(run("grep", { pattern: "x", path: ".." })).rejects.toThrow(/escapes/);
  });
  it("does not follow symlinked directories out of the workspace", async () => {
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "o.txt"), "OUTSIDE_MARKER\n");
    try { await symlink(outside, join(cwd, "lnk"), "junction"); } catch { return; }
    expect(await run("grep", { pattern: "OUTSIDE_MARKER" })).toMatch(/no matches/);
  });
});

describe("touches", () => {
  it("write_file and edit_file declare the path they modify", () => {
    for (const n of ["write_file", "edit_file"]) {
      expect(tool(n).touches!({ path: "src/a.ts" } as any, { cwd })).toEqual([resolve(cwd, "src/a.ts")]);
    }
  });
});
