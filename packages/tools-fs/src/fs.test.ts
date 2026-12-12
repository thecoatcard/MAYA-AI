import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 });
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsTools, redactSecrets, scrubEnv, resolveInside, runShell, shouldBashTaint, resetSession } from "./index.js";

const tool = (n: string) => fsTools.find((t) => t.name === n)!;
const run = (n: string, args: any, cwd: string, signal?: AbortSignal) => tool(n).run(args, { cwd, signal });

let root: string, cwd: string, outside: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cc-fs-"));
  cwd = join(root, "work");
  outside = join(root, "outside");
  await mkdir(cwd);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "TOPSECRET");
  await writeFile(join(cwd, "ok.txt"), "hello");
  await writeFile(join(cwd, "..weird"), "dotdot-name");
});
afterAll(async () => {
  resetSession(cwd);
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
});

describe("path guard", () => {
  it("rejects .. and absolute escapes, allows '..name' children", async () => {
    await expect(run("read_file", { path: "../outside/secret.txt" }, cwd)).rejects.toThrow(/escapes/);
    await expect(run("read_file", { path: join(outside, "secret.txt") }, cwd)).rejects.toThrow(/escapes/);
    await expect(run("read_file", { path: "a/../../outside/secret.txt" }, cwd)).rejects.toThrow(/escapes/);
    expect(await run("read_file", { path: "..weird" }, cwd)).toBe("dotdot-name");
  });
  it("rejects NUL and alternate data streams", async () => {
    await expect(resolveInside(cwd, "ok.txt\0.png")).rejects.toThrow();
    if (process.platform === "win32") await expect(resolveInside(cwd, "ok.txt:stream")).rejects.toThrow();
  });
  it("blocks junction/symlink escape for read and write", async () => {
    await symlink(outside, join(cwd, "link"), "junction");
    await expect(run("read_file", { path: "link/secret.txt" }, cwd)).rejects.toThrow(/escapes/);
    await expect(run("write_file", { path: "link/new.txt", content: "x" }, cwd)).rejects.toThrow(/escapes/);
    await expect(run("write_file", { path: "link/deeper/new.txt", content: "x" }, cwd)).rejects.toThrow(/escapes/);
  });
  if (process.platform === "win32") {
    it("rejects drive-relative / UNC / \\\\?\\ forms", async () => {
      await expect(resolveInside(cwd, "\\\\?\\C:\\Windows\\win.ini")).rejects.toThrow();
      await expect(resolveInside(cwd, "\\\\server\\share\\x")).rejects.toThrow();
      await expect(resolveInside(cwd, "D:\\x")).rejects.toThrow();
    });
  }
});

describe("file tools", () => {
  it("read_file refuses binary, truncates huge", async () => {
    await writeFile(join(cwd, "bin.dat"), Buffer.from([1, 2, 0, 3]));
    await expect(run("read_file", { path: "bin.dat" }, cwd)).rejects.toThrow(/Binary/);
    await writeFile(join(cwd, "big.txt"), "a".repeat(1_000_000));
    const r = await run("read_file", { path: "big.txt" }, cwd);
    expect(r.length).toBeLessThan(300_000);
    expect(r).toMatch(/truncated/);
    await expect(run("read_file", { path: "." }, cwd)).rejects.toThrow(/regular file/);
  });
  it("write_file will not overwrite without overwrite=true", async () => {
    await expect(run("write_file", { path: "ok.txt", content: "new" }, cwd)).rejects.toThrow(/already exists/);
    expect(await readFile(join(cwd, "ok.txt"), "utf8")).toBe("hello");
    await run("write_file", { path: "sub/n.txt", content: "n" }, cwd);
    await run("write_file", { path: "ok.txt", content: "new", overwrite: true }, cwd);
    expect(await readFile(join(cwd, "ok.txt"), "utf8")).toBe("new");
  });
  it("edit_file needs a unique match", async () => {
    await writeFile(join(cwd, "e.txt"), "a b a");
    await expect(run("edit_file", { path: "e.txt", old_string: "a", new_string: "c" }, cwd)).rejects.toThrow(/exactly once/);
    await run("edit_file", { path: "e.txt", old_string: "b", new_string: "$&" }, cwd);
    expect(await readFile(join(cwd, "e.txt"), "utf8")).toBe("a $& a");
  });
  it("glob refuses escaping patterns and caps results", async () => {
    await expect(run("glob", { pattern: "../**" }, cwd)).rejects.toThrow();
    await expect(run("glob", { pattern: "a/../../*" }, cwd)).rejects.toThrow();
    await expect(run("glob", { pattern: "/etc/*" }, cwd)).rejects.toThrow();
    await expect(run("glob", { pattern: "C:\\*" }, cwd)).rejects.toThrow();
    await mkdir(join(cwd, "many"));
    for (let i = 0; i < 520; i++) await writeFile(join(cwd, "many", `f${i}.m`), "");
    const r = await run("glob", { pattern: "many/*.m" }, cwd);
    expect(r.split("\n").filter((l) => l.endsWith(".m")).length).toBe(500);
    expect(r).toMatch(/truncated/);
  });
});

describe("bash", () => {
  it("states which shell it uses", () => {
    // intentional change: Windows now prefers PowerShell (pwsh / powershell.exe) over cmd.exe; elsewhere bash then sh
    expect(tool("bash").description).toMatch(process.platform === "win32" ? /PowerShell|cmd\.exe/ : /bash|\/bin\/sh/);
  });
  it("does not leak credentials to the child, and redacts if echoed", async () => {
    const saved = { ...process.env };
    process.env.GEMINI_API_KEYS = "AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345,AIzaSyOTHEROTHEROTHEROTHEROTHER123456";
    process.env.GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    process.env.GMAIL_APP_PASSWORD = "abcd efgh ijkl mnop";
    try {
      const probe = `node -e "console.log(JSON.stringify(Object.keys(process.env).filter(k=>/GEMINI|GITHUB|GMAIL|NOTION/.test(k))))"`;
      expect(await run("bash", { command: probe }, cwd)).toMatch(/^\[\]$/m); // intentional: output first, then an "[exit N in Ns]" footer
      const r = redactSecrets("key=AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 pw abcd efgh ijkl mnop");
      expect(r).not.toMatch(/AIza|ghp_|abcd efgh/);
      expect(Object.keys(scrubEnv())).not.toContain("GITHUB_TOKEN");
    } finally {
      for (const k of ["GEMINI_API_KEYS", "GITHUB_TOKEN", "GMAIL_APP_PASSWORD"]) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
  it("kills the whole process tree on timeout", async () => {
    const t0 = Date.now();
    const cmd = process.platform === "win32"
      ? `cmd /c "ping -n 30 127.0.0.1 >nul & echo never"`
      : `sleep 30 & sleep 30; echo never`;
    const r = await runShell(cmd, { cwd, timeoutMs: 1000 });
    expect(r).toMatch(/timed out/);
    expect(r).not.toMatch(/never/);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
  it("aborts on signal and caps output", async () => {
    const ac = new AbortController();
    const p = run("bash", { command: process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30" }, cwd, ac.signal);
    setTimeout(() => ac.abort(), 300);
    expect(await p).toMatch(/aborted/);
    const big = await run("bash", { command: `node -e "process.stdout.write('x'.repeat(500000))"` }, cwd);
    expect(big.length).toBeLessThan(21_000);
    expect(big).toMatch(/truncated/);
  });
});

describe("workspace-trust tainting for fs and bash", () => {
  it("read_file and grep taint only when workspace is untrusted", async () => {
    const t1: string[] = [];
    await tool("read_file").run({ path: "ok.txt" }, { cwd, trustedWorkspace: true, markUntrusted: (s) => t1.push(s ?? "") });
    await tool("grep").run({ pattern: "hello" }, { cwd, trustedWorkspace: true, markUntrusted: (s) => t1.push(s ?? "") });
    expect(t1).toEqual([]);

    const t2: string[] = [];
    await tool("read_file").run({ path: "ok.txt" }, { cwd, trustedWorkspace: false, markUntrusted: (s) => t2.push(s ?? "") });
    await tool("grep").run({ pattern: "hello" }, { cwd, trustedWorkspace: false, markUntrusted: (s) => t2.push(s ?? "") });
    expect(t2).toEqual(["read_file", "grep"]);
  });

  it("shouldBashTaint allows read-only and local test commands in trusted workspaces only", () => {
    expect(shouldBashTaint("git status", cwd, false)).toBe(true);
    expect(shouldBashTaint("git status", cwd, true)).toBe(false);
    expect(shouldBashTaint("vitest run", cwd, true)).toBe(false);
    expect(shouldBashTaint("npm test", cwd, true)).toBe(false);
    expect(shouldBashTaint("pnpm test", cwd, true)).toBe(false);
    expect(shouldBashTaint("tsc --noEmit", cwd, true)).toBe(false);
    expect(shouldBashTaint("curl https://example.com", cwd, true)).toBe(true);
    expect(shouldBashTaint("vitest run && curl https://example.com", cwd, true)).toBe(true);
    expect(shouldBashTaint("cat ../outside/secret.txt", cwd, true)).toBe(true);
    expect(shouldBashTaint("node -e \"console.log(1)\"", cwd, true)).toBe(true);
  });
});
