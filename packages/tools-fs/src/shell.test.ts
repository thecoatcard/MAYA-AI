import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 }); // every bash call spawns a PowerShell (~1 s, slower under load)
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fsTools, runInSession, runShell, shellInfo, stripAnsi, createStreamRedactor, listJobs, shutdownJobs, onJobEvent, jobOutput, killJob, startJob,
  MAX_JOBS_PER_WORKSPACE, resetSession, type JobEvent,
} from "./index.js";
import { createAnsiStripper } from "./shell.js";

const isWin = process.platform === "win32";
const tool = (n: string) => fsTools.find((t) => t.name === n)!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

let root: string, ws: string;
const ctx = (extra: any = {}) => ({ cwd: ws, ...extra });
const bash = (command: string, extra: any = {}, c: any = {}) => tool("bash").run({ command, ...extra }, ctx(c));

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cc-sh-")));
  ws = join(root, "ws");
  await mkdir(ws);
});
afterEach(async () => { await shutdownJobs(); });
afterAll(async () => { await shutdownJobs(); resetSession(); await sleep(500); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {}); }, 60_000);

describe("shell info", () => {
  it("names the shell and gives syntax hints", () => {
    const s = shellInfo();
    expect(s.summary).toContain(s.name);
    const d = tool("bash").description;
    expect(d).toContain(s.name);
    expect(d).toMatch(/interactive/i);
    if (isWin && (s.kind === "powershell")) expect(d).toMatch(/`;`.*NOT `&&`/);
  });
});

describe("persistent session", () => {
  it("keeps the cwd between calls and reports [cwd: ...]", async () => {
    await mkdir(join(ws, "sub", "deep"), { recursive: true });
    let r = await bash("cd sub");
    expect(r).toMatch(/\[cwd: sub\]/);
    r = await bash("cd deep");
    expect(r).toMatch(/\[cwd: sub\/deep\]/);
    await writeFile(join(ws, "sub", "deep", "marker.txt"), "m");
    r = await bash(isWin ? "Get-ChildItem -Name" : "ls");
    expect(r).toContain("marker.txt");
    r = await bash("cd ../..");
    expect(r).toMatch(/\[cwd: \.\]/);
  });
  it("refuses to end outside the workspace: resets to the root and says so", async () => {
    await bash("cd sub");
    const r = await bash("cd ../..");
    expect(r).toMatch(/cwd reset/);
    expect(r).toMatch(/\[cwd: \.\]/);
    const after = await bash(`node -p "process.cwd()"`);
    expect(after).toContain(ws);
  });
  it("persists simple env changes but never secret-looking names", async () => {
    await bash(isWin ? "$env:CC_TEST_VAR='hello'; $env:MY_SECRET_TOKEN='abcdefghijklmnop'; $env:CC_KEYBOARD='x'" : "export CC_TEST_VAR=hello MY_SECRET_TOKEN=abcdefghijklmnop CC_KEYBOARD=x");
    const r = await bash(`node -e "console.log(process.env.CC_TEST_VAR, process.env.MY_SECRET_TOKEN, process.env.CC_KEYBOARD)"`);
    expect(r).toMatch(/hello undefined undefined/);
    await bash(isWin ? "Remove-Item Env:CC_TEST_VAR" : "unset CC_TEST_VAR");
    expect(await bash(`node -e "console.log(String(process.env.CC_TEST_VAR))"`)).toMatch(/undefined/);
  });
  it("sessions are per workspace", async () => {
    const other = join(root, "ws2");
    await mkdir(join(other, "x"), { recursive: true });
    await tool("bash").run({ command: "cd x" }, { cwd: other } as any);
    expect(await bash("cd .")).toMatch(/\[cwd: \.\]/);
  });
  it("reports exit code and duration", async () => {
    const r = await bash(`node -e "process.exit(3)"`);
    expect(r).toMatch(/\[exit 3 in [\d.]+s\]/);
  });
  it("uses UTF-8 and strips ANSI/colour noise, sets CI", async () => {
    await writeFile(join(ws, "ansi.js"), `console.log("\\x1b[31mred\\x1b[0m ünï ✓ CI=" + process.env.CI + " NO_COLOR=" + process.env.NO_COLOR)`);
    const r = await bash("node ansi.js");
    expect(r).toContain("red ünï ✓ CI=1 NO_COLOR=1");
    expect(r).not.toMatch(/\x1b/);
  });
  it("detects binary output", async () => {
    await writeFile(join(ws, "bin.js"), "process.stdout.write(Buffer.from([0,1,2,0,255]))");
    expect(await bash("node bin.js")).toMatch(/binary output detected/);
  });
  it("closes stdin so waiting commands fail fast", async () => {
    await writeFile(join(ws, "stdin.js"), "process.stdin.on('data',()=>{});process.stdin.on('end',()=>console.log('EOF'))");
    const t0 = Date.now();
    expect(await bash("node stdin.js", { timeout_seconds: 20 })).toContain("EOF");
    expect(Date.now() - t0).toBeLessThan(15_000);
  });
  it("keeps head and tail of long output", async () => {
    await writeFile(join(ws, "long.js"), "console.log('HEAD'); for(let i=0;i<5000;i++) console.log('line '+i); console.log('TAIL')");
    const r = await bash("node long.js");
    expect(r).toContain("HEAD");
    expect(r).toContain("TAIL");
    expect(r).toMatch(/output truncated: \d+ chars omitted/);
    expect(r.length).toBeLessThan(21_000);
  });
});

describe("streaming", () => {
  it("streams chunks via onOutput (batched) and redacts tokens split across chunks", async () => {
    const saved = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    try {
      await writeFile(join(ws, "split.js"),
        `const t='AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345';process.stdout.write('key='+t.slice(0,12));` +
        `setTimeout(()=>process.stdout.write(t.slice(12,25)),200);setTimeout(()=>console.log(t.slice(25)+' ghp_abcdefghijklmnopqrstuvwxyz0123456789 done'),400);`);
      const chunks: { stream: string; text: string }[] = [];
      const final = await bash("node split.js", {}, { onOutput: (c: any) => chunks.push(c) });
      const streamed = chunks.map((c) => c.text).join("");
            expect(streamed).not.toMatch(/AIza|ghp_|FAKEFAKE/);
      expect(streamed).toContain("[redacted]");
      expect(streamed).toContain("done");
      expect(final).not.toMatch(/AIza|ghp_/);
      expect(chunks.every((c) => c.stream === "stdout" || c.stream === "stderr")).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved;
    }
  });
  it("batches plain output into several chunks over time", async () => {
    await writeFile(join(ws, "slow.js"), "console.log('one');setTimeout(()=>console.log('two'),400)");
    const chunks: any[] = [];
    await bash("node slow.js", {}, { onOutput: (c: any) => chunks.push(c) });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.text).join("")).toMatch(/one\s+two/);
  });
  it("stream redactor holds a partial token until it completes (unit)", () => {
    const r = createStreamRedactor({});
    const tok = "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    let out = r.push("x " + tok.slice(0, 10));
    out += r.push(tok.slice(10, 22));
    out += r.push(tok.slice(22) + " tail\n");
    out += r.flush();
    expect(out).toBe("x [redacted] tail\n");
    const r2 = createStreamRedactor({});
    expect(r2.push("Bearer abcdefghijklmnopqrstuvwxyz")).toBe("");
    expect(r2.push("0123456789 ok\n") + r2.flush()).toBe("[redacted] ok\n");
  });
  it("emits plain lines promptly (no holdback past whitespace)", () => {
    const r = createStreamRedactor({});
    expect(r.push("tick\n")).toBe("tick\n");
  });
  it("ANSI stripper handles sequences split across chunks", () => {
    const a = createAnsiStripper();
    expect(a.push("a\x1b[3") + a.push("1mb\x1b[0m") + a.end()).toBe("ab");
    expect(stripAnsi("\x1b[1;32mgreen\x1b[0m \x1b]0;title\x07done")).toBe("green done");
  });
});

describe("timeout and abort", () => {
  it("kills the whole process tree (child and grandchild) on timeout", async () => {
    await writeFile(join(ws, "grand.js"), "require('fs').writeFileSync('grand.pid', String(process.pid)); setInterval(()=>{},1000)");
    await writeFile(join(ws, "child.js"),
      "require('fs').writeFileSync('child.pid', String(process.pid)); require('child_process').spawn(process.execPath,['grand.js'],{stdio:'ignore'}); setInterval(()=>{},1000)");
    const t0 = Date.now();
    const r = await bash("node child.js", { timeout_seconds: 4 });
    expect(r).toMatch(/timed out after 4s/);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const { readFileSync } = await import("node:fs");
    const pids = ["child.pid", "grand.pid"].map((f) => Number(readFileSync(join(ws, f), "utf8")));
    await sleep(800);
    for (const p of pids) expect(alive(p), `pid ${p} should be dead`).toBe(false);
  }, 30_000);
  it("abort signal kills the command and reports it", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const r = await bash(`node -e "setInterval(()=>{},1000)"`, {}, { signal: ac.signal });
    expect(r).toMatch(/aborted/);
  }, 20_000);
  it("runShell (stateless) still works with an explicit timeout", async () => {
    expect(await runShell(`node -e "console.log(42)"`, { cwd: ws, timeoutMs: 20_000 })).toMatch(/42/);
  });
});

describe("background jobs", () => {
  const ticker = `node -e "setInterval(()=>console.log('tick'),300)"`;
  it("starts, streams events, reads incrementally, kills, and reports exited", async () => {
    const events: JobEvent[] = [];
    const off = onJobEvent((e) => events.push(e));
    try {
      const start = await bash(ticker, { run_in_background: true });
      const id = /job\d+/.exec(start)![0];
      expect(start).toMatch(/Started background job/);
      expect(start).toContain("tick");
      await sleep(900);
      const out1 = await tool("bash_output").run({ job_id: id }, ctx());
      expect(out1).toMatch(/tick/);
      expect(out1).toMatch(/status: running; cursor: \d+/);
      const cursor = Number(/cursor: (\d+)/.exec(out1)![1]);
      await sleep(700);
      const out2 = await tool("bash_output").run({ job_id: id, since: cursor }, ctx());
      expect(out2).toMatch(/tick/);
      expect(await tool("bash_jobs").run({}, ctx())).toContain(id);
      const killed = await tool("bash_kill").run({ job_id: id }, ctx());
      expect(killed).toMatch(/killed/);
      const info = listJobs().find((j) => j.id === id)!;
      expect(info.status).toBe("killed");
      expect(alive(info.pid!)).toBe(false);
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["started", "output", "exited"]));
      expect(await tool("bash_output").run({ job_id: id }, ctx())).toMatch(/killed/);
    } finally { off(); }
  }, 30_000);
  it("reports exit code of a job that ends by itself", async () => {
    await writeFile(join(ws, "job-exit-fixture.cjs"), "console.log('bye'); process.exitCode = 5;");
    const events: JobEvent[] = [];
    const off = onJobEvent((event) => events.push(event));
    try {
      const start = await bash("node job-exit-fixture.cjs", { run_in_background: true });
      expect(start).toMatch(/Started background job/);
      const id = /job\d+/.exec(start)![0];
      // Start returns after startup output, not necessarily after PowerShell exits.
      await vi.waitFor(() => {
        expect(events.find((event) => event.type === "exited" && event.job.id === id))
          .toMatchObject({ type: "exited", job: { id, status: "exited", exitCode: 5 } });
      }, { timeout: 10_000, interval: 50 });
      expect(jobOutput(id, 0)).toMatchObject({ status: "exited", exitCode: 5, text: expect.stringContaining("bye") });
    } finally { off(); }
  }, 20_000);
  it("caps concurrent jobs per workspace", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_JOBS_PER_WORKSPACE; i++) ids.push((await startJob(`node -e "setInterval(()=>{},1000)"`, { workspace: ws })).id);
    await expect(startJob(`node -e "1"`, { workspace: ws })).rejects.toThrow(/Too many background jobs/);
    await killJob(ids[0]);
    await expect(startJob(`node -e "setInterval(()=>{},1000)"`, { workspace: ws })).resolves.toBeTruthy();
  }, 40_000);
  it("shutdownJobs kills everything (no leftovers)", async () => {
    const a = await startJob(`node -e "setInterval(()=>{},1000)"`, { workspace: ws });
    const b = await startJob(`node -e "setInterval(()=>{},1000)"`, { workspace: ws });
    await sleep(500);
    await shutdownJobs(ws);
    for (const j of [a, b]) {
      const info = listJobs().find((x) => x.id === j.id)!;
      expect(info.status).not.toBe("running");
      expect(alive(info.pid!)).toBe(false);
    }
  }, 30_000);
  it("redacts secrets in job output and bash_output refuses unknown jobs", async () => {
    await writeFile(join(ws, "leak.js"), "console.log('t=AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345')");
    const start = await bash("node leak.js", { run_in_background: true });
    expect(start).not.toMatch(/AIza/);
    await expect(tool("bash_output").run({ job_id: "job9999" }, ctx())).rejects.toThrow(/Unknown job/);
  }, 20_000);
  it("bash.riskFor classifies per call, background is at least write", () => {
    const b = tool("bash");
    expect(b.riskFor!({ command: "git status" }, ctx())).toBe("read");
    expect(b.riskFor!({ command: "rm -rf x" }, ctx())).toBe("destructive");
    expect(b.riskFor!({ command: "git status", run_in_background: true }, ctx())).toBe("write");
    expect(tool("bash_output").risk).toBe("read");
    expect(tool("bash_jobs").risk).toBe("read");
    expect(tool("bash_kill").risk).toBe("write");
  });
});

describe("runInSession", () => {
  it("returns the text and cwd", async () => {
    const r = await runInSession("cd .", { workspace: ws });
    expect(r.cwd).toBe(".");
    expect(r.text).toMatch(/\[exit 0/);
  });
});
