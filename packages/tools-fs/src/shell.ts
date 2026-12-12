import { spawn, execFile, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createStreamRedactor, isInsideRel, isSecretEnvName, redactSecrets, scrubEnv } from "./safety.js";

export const isWin = process.platform === "win32";

// ---------------------------------------------------------------- shell selection

export type ShellKind = "pwsh" | "powershell" | "cmd" | "bash" | "sh";

export interface ShellInfo {
  kind: ShellKind;
  /** Executable to spawn. */
  exe: string;
  /** Human-readable name, e.g. "Windows PowerShell 5.1 (powershell.exe)". */
  name: string;
  /** Syntax hints for the model. */
  hint: string;
  /** One paragraph for a system prompt: shell + hints + session semantics. */
  summary: string;
}

function findOnPath(names: string[]): string | undefined {
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}

const HINTS: Record<ShellKind, string> = {
  powershell:
    "Windows PowerShell 5.1 syntax: chain commands with `;` (NOT `&&` or `||`, which are parse errors in 5.1); use cmdlets (Get-ChildItem, Get-Content, Select-String, Copy-Item, Remove-Item, New-Item -ItemType Directory); " +
    "env vars are `$env:NAME` (set with `$env:NAME='x'`); quote paths with spaces; `export`, `ls -la`, `cat -n`, `touch`, `rm -rf`, `grep`, heredocs and `$(...)` bash idioms do not work; " +
    "use `-Force`/`-Confirm:$false` instead of prompts; native programs (node, git, npm) run directly.",
  pwsh:
    "PowerShell 7+ syntax: `&&` and `||` work; use cmdlets (Get-ChildItem, Get-Content, Select-String); env vars are `$env:NAME`; " +
    "quote paths with spaces; bash idioms like `export`, `touch`, heredocs and `$(...)` are not PowerShell; use `-Force`/`-Confirm:$false` instead of prompts.",
  cmd:
    "cmd.exe syntax: chain with `&` or `&&`; use dir, type, copy, move, del, mkdir, findstr, where; env vars are `%NAME%` (set with `set NAME=x`); " +
    "this is NOT bash or PowerShell (no `ls`, `cat`, `grep`, `export`, `$env:`).",
  bash: "bash syntax: `&&`, pipes, `$(...)`, heredocs and `export NAME=x` work; use standard POSIX tools.",
  sh: "POSIX sh syntax: `&&`, pipes and `$(...)` work; no bash-only features ([[ ]], arrays, process substitution).",
};

const NAMES: Record<ShellKind, string> = {
  powershell: "Windows PowerShell 5.1 (powershell.exe)",
  pwsh: "PowerShell 7+ (pwsh)",
  cmd: "cmd.exe (Windows Command Prompt)",
  bash: "bash",
  sh: "/bin/sh",
};

function resolveExe(kind: ShellKind): string | undefined {
  switch (kind) {
    case "pwsh": return findOnPath(isWin ? ["pwsh.exe"] : ["pwsh"]);
    case "powershell":
      if (!isWin) return undefined;
      return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    case "cmd": return isWin ? process.env.ComSpec || "cmd.exe" : undefined;
    case "bash": return isWin ? undefined : existsSync("/bin/bash") ? "/bin/bash" : undefined;
    case "sh": return isWin ? undefined : "/bin/sh";
  }
}

/** Pick the shell: COATCARD_SHELL override when usable, else PowerShell (pwsh, then powershell.exe) then cmd on Windows, bash then sh elsewhere. */
export function pickShellKind(): ShellKind {
  const forced = (process.env.COATCARD_SHELL ?? "").trim().toLowerCase() as ShellKind;
  if (forced && forced in HINTS && resolveExe(forced)) return forced;
  const order: ShellKind[] = isWin ? ["pwsh", "powershell", "cmd"] : ["bash", "sh"];
  return order.find((k) => resolveExe(k)) ?? (isWin ? "cmd" : "sh");
}

/** Description of the shell `bash` runs commands in; embed `summary` in the system prompt. */
export function shellInfo(kind: ShellKind = pickShellKind()): ShellInfo {
  const exe = resolveExe(kind) ?? (isWin ? "cmd.exe" : "/bin/sh");
  const name = NAMES[kind];
  const hint = HINTS[kind];
  return {
    kind, exe, name, hint,
    summary:
      `The bash tool runs commands in ${name} in a persistent session: the working directory (and simple exported env var changes) carry over between calls, ` +
      `and each result ends with [cwd: ...]. ${hint}`,
  };
}

export function familyOf(kind: ShellKind): "ps" | "cmd" | "sh" {
  return kind === "pwsh" || kind === "powershell" ? "ps" : kind === "cmd" ? "cmd" : "sh";
}

// ---------------------------------------------------------------- ANSI / text helpers

// CSI sequences, OSC sequences (BEL or ST terminated), two-char escapes.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** Tidy decoded output: drop ANSI escapes, normalise CRLF/lone CR, remove other control characters. */
function tidy(text: string): string {
  return stripAnsi(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

export interface TextCleaner { push(text: string): string; end(): string }

/** Stateful ANSI stripper that holds back an escape sequence split across chunks. */
export function createAnsiStripper(): TextCleaner {
  let carry = "";
  return {
    push(text) {
      let s = carry + text;
      carry = "";
      const m = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/.exec(s);
      if (m && s.length - m.index < 256) { carry = s.slice(m.index); s = s.slice(0, m.index); }
      // A trailing CR may be the first half of CRLF.
      if (s.endsWith("\r")) { carry = "\r" + carry; s = s.slice(0, -1); }
      return tidy(s);
    },
    end() { const s = carry; carry = ""; return tidy(s); },
  };
}

class OutPipe {
  private dec = new StringDecoder("utf8");
  private ansi = createAnsiStripper();
  private red = createStreamRedactor();
  write(buf: Buffer): string { return this.red.push(this.ansi.push(this.dec.write(buf))); }
  end(): string {
    const tail = this.ansi.push(this.dec.end()) + this.ansi.end();
    return this.red.push(tail) + this.red.flush();
  }
}

/** Keeps the head and the tail of a long text without holding the middle in memory. */
export class HeadTail {
  private head = "";
  private tail = "";
  total = 0;
  constructor(private headMax: number, private tailMax: number) {}
  add(text: string): void {
    if (!text) return;
    this.total += text.length;
    if (this.head.length < this.headMax) {
      const take = this.headMax - this.head.length;
      this.head += text.slice(0, take);
      text = text.slice(take);
    }
    if (text) {
      this.tail += text;
      if (this.tail.length > this.tailMax * 2) this.tail = this.tail.slice(-this.tailMax);
    }
  }
  render(): string {
    if (this.total <= this.headMax + this.tailMax) return this.head + this.tail;
    const tail = this.tail.slice(-this.tailMax);
    const omitted = this.total - this.head.length - tail.length;
    return `${this.head}\n[output truncated: ${omitted} chars omitted from the middle]\n${tail}`;
  }
}

// ---------------------------------------------------------------- process-tree kill

/** Kill a process and all of its children. */
export async function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (isWin) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => resolve());
    });
  } else {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
}

/**
 * Windows only: taskkill /T walks the tree as it is at that instant, so a child spawned during the kill can be orphaned.
 * Orphans keep ParentProcessId = the dead pid, so look them up by that and kill their trees too. Resolves when done.
 */
export function sweepOrphans(pid: number | undefined): Promise<void> {
  if (!isWin || !pid) return Promise.resolve();
  const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Math.trunc(pid)}" | ForEach-Object { taskkill /pid $_.ProcessId /T /F | Out-Null }`;
  return new Promise((res) => {
    execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 10_000 }, () => res());
  });
}

/** Synchronous variant for process 'exit' handlers. */
export function killTreeSync(pid: number | undefined): void {
  if (!pid) return;
  if (isWin) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }
}

// ---------------------------------------------------------------- sessions

export interface Session {
  /** Realpath of the workspace root. */
  root: string;
  /** Current directory (realpath, always inside root). */
  cwd: string;
  /** Persisted env changes: name -> value, or null = unset. */
  env: Map<string, string | null>;
}

const sessions = new Map<string, Session>();
const keyOf = (p: string) => (isWin ? p.toLowerCase() : p);

/** Stable key identifying a workspace (realpath, case-folded on Windows). */
export async function workspaceKey(workspace: string): Promise<string> {
  return keyOf(await realpath(workspace).catch(() => workspace));
}

export async function getSession(workspace: string): Promise<Session> {
  const root = await realpath(workspace).catch(() => workspace);
  const k = keyOf(root);
  let s = sessions.get(k);
  if (!s) { s = { root, cwd: root, env: new Map() }; sessions.set(k, s); }
  return s;
}

/** Forget the persistent session of a workspace (cwd back to the root, env changes dropped). */
export function resetSession(workspace?: string): void {
  if (!workspace) { sessions.clear(); return; }
  sessions.delete(keyOf(workspace));
  void realpath(workspace).then((r) => sessions.delete(keyOf(r)), () => {});
}

const NOISE_ENV: Record<string, string> = {
  CI: "1", NO_COLOR: "1", TERM: "dumb", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat", NPM_CONFIG_UPDATE_NOTIFIER: "false",
  NPM_CONFIG_FUND: "false", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
};

/** Scrubbed environment for a command, plus the session's persisted changes. */
export function buildEnv(session?: Session): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...scrubEnv(), ...NOISE_ENV };
  // FORCE_COLOR=0 together with NO_COLOR makes Node print a warning; NO_COLOR alone already disables colour.
  delete env.FORCE_COLOR;
  if (session) {
    for (const [k, v] of session.env) {
      if (v === null) delete env[k]; else env[k] = v;
    }
  }
  return env;
}

const ENV_SKIP = new Set([
  "PWD", "OLDPWD", "SHLVL", "_", "PROMPT", "PSMODULEPATH", "ERRORLEVEL", "CMDCMDLINE", "CMDEXTVERSION", "COPYCMD", "DIRCMD",
  "PSEXECUTIONPOLICYPREFERENCE", "RANDOM", "LINENO", "TERM_PROGRAM", "NO_COLOR", "FORCE_COLOR", "CI", "TERM",
]);
const MAX_SESSION_ENV = 64;

/** Fold the env diff (baseline -> after the command) into the session. Secret-looking names/values are never persisted. */
export function applyEnvDelta(session: Session, baseline: NodeJS.ProcessEnv, after: Map<string, string>): string[] {
  const norm = (k: string) => (isWin ? k.toUpperCase() : k);
  const base = new Map<string, [string, string]>();
  for (const [k, v] of Object.entries(baseline)) if (v !== undefined) base.set(norm(k), [k, v]);
  const afterN = new Map<string, [string, string]>();
  for (const [k, v] of after) afterN.set(norm(k), [k, v]);
  const changed: string[] = [];
  const ok = (name: string) =>
    !!name && !name.startsWith("=") && !name.toUpperCase().startsWith("__CC_") && !ENV_SKIP.has(name.toUpperCase()) && !isSecretEnvName(name) && !/[\s=]/.test(name);
  const setOverride = (name: string, v: string | null) => {
    for (const k of [...session.env.keys()]) if (norm(k) === norm(name)) session.env.delete(k);
    if (session.env.size < MAX_SESSION_ENV) { session.env.set(name, v); changed.push(name); }
  };
  for (const [n, [name, v]] of afterN) {
    const b = base.get(n);
    if (b && b[1] === v) continue;
    if (!ok(name) || v.length > 8192 || redactSecrets(v) !== v) continue;
    setOverride(name, v);
  }
  for (const [n, [name]] of base) {
    if (afterN.has(n) || !ok(name)) continue;
    setOverride(name, null);
  }
  return changed;
}

/** Validate a directory reported by the shell: must exist and stay inside the workspace. Returns the real path or null. */
export async function validateCwd(root: string, candidate: string): Promise<string | null> {
  try {
    const real = await realpath(candidate.trim());
    return isInsideRel(relative(root, real)) ? real : null;
  } catch { return null; }
}

export function relCwd(session: Pick<Session, "root" | "cwd">): string {
  const r = relative(session.root, session.cwd).replace(/\\/g, "/");
  return r === "" ? "." : r;
}

// ---------------------------------------------------------------- spawn specs

interface StateFiles { cwd: string; env: string; rc: string }

export interface SpawnSpec { exe: string; args: string[]; verbatim?: boolean }

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Build the process invocation. With `st`, the command is wrapped so the final cwd, env and exit code are written to the state files. */
export function buildSpawn(info: ShellInfo, command: string, st: StateFiles | null): SpawnSpec {
  switch (info.kind) {
    case "pwsh":
    case "powershell": {
      const pre =
        "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;$global:LASTEXITCODE=0\n";
      let script: string;
      if (st) {
        // Run inside a script block piped to Out-Default so table output is flushed before we write state and exit.
        script =
          pre + "& {\n" + command + "\n$global:__cc_ok=$?;$global:__cc_ec=$LASTEXITCODE\n} | Out-Default\n" +
          `$__cc_rc=if($__cc_ec -ne $null -and $__cc_ec -ne 0){$__cc_ec}elseif($__cc_ok){0}else{1};` +
          `try{[IO.File]::WriteAllText(${psq(st.rc)},[string]$__cc_rc);` +
          `[IO.File]::WriteAllText(${psq(st.cwd)},(Get-Location).ProviderPath);` +
          `[IO.File]::WriteAllLines(${psq(st.env)},[string[]](Get-ChildItem Env: | ForEach-Object {$_.Name+'='+($_.Value -replace '[\r\n]',' ')}))}catch{};` +
          `exit $__cc_rc`;
      } else {
        script = pre + "& {\n" + command + "\n$global:__cc_ok=$?;$global:__cc_ec=$LASTEXITCODE\n} | Out-Default\n" +
          "exit $(if($__cc_ec -ne $null -and $__cc_ec -ne 0){$__cc_ec}elseif($__cc_ok){0}else{1})";
      }
      return { exe: info.exe, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script] };
    }
    case "cmd": {
      let line = `chcp 65001>nul & ${command}`;
      if (st) line += ` & call echo %^errorlevel%>"${st.rc}" & cd>"${st.cwd}" & set>"${st.env}"`;
      return { exe: info.exe, args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
    }
    default: {
      let script = command;
      if (st) {
        const q = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;
        script =
          `trap '__cc_rc=$?; pwd -P >${q(st.cwd)}; env >${q(st.env)}; echo $__cc_rc >${q(st.rc)}' EXIT\n` + command;
      }
      return { exe: info.exe, args: info.kind === "bash" ? ["-lc", script] : ["-c", script] };
    }
  }
}

// ---------------------------------------------------------------- execution

const HEAD_CHARS = 7000;
const TAIL_CHARS = 13000;
export const MAX_OUTPUT = HEAD_CHARS + TAIL_CHARS;
const MAX_RAW_BYTES = 128 * 1024 * 1024; // kill runaway producers
const MAX_STREAMED_CHARS = 4 * 1024 * 1024;
const BATCH_MS = 75;

export type OutputChunk = { stream: "stdout" | "stderr"; text: string };

export interface ExecOptions {
  /** Directory to run in (the session cwd). */
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Environment for the child (default: buildEnv(session)). */
  env?: NodeJS.ProcessEnv;
  shell?: ShellKind;
  onOutput?: (c: OutputChunk) => void;
  /** When given, the final cwd / env changes are tracked and written back. */
  session?: Session;
}

export interface ExecResult {
  /** Exit code, or "timeout" / "aborted". */
  code: number | string;
  /** Head+tail of the combined, redacted, ANSI-free output. */
  output: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  binary: boolean;
  /** Notes to show before the footer. */
  notes: string[];
}

export function executeCommand(command: string, o: ExecOptions): Promise<ExecResult> {
  const t0 = Date.now();
  const info = shellInfo(o.shell);
  return new Promise((resolve) => {
    const result = (p: Partial<ExecResult>): ExecResult => ({
      code: 0, output: "", durationMs: Date.now() - t0, timedOut: false, aborted: false, binary: false, notes: [], ...p,
    });
    if (o.signal?.aborted) return resolve(result({ code: "aborted", aborted: true, notes: ["[aborted before start]"] }));

    const base = join(tmpdir(), `coatcard-sh-${randomBytes(6).toString("hex")}`);
    const st: StateFiles | null = o.session ? { cwd: base + ".cwd", env: base + ".env", rc: base + ".rc" } : null;
    const env = o.env ?? buildEnv(o.session);
    const spec = buildSpawn(info, command, st);
    let child: ChildProcess;
    try {
      child = spawn(spec.exe, spec.args, {
        cwd: o.cwd, env, windowsHide: true, detached: !isWin, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e: any) {
      return resolve(result({ code: 1, output: `failed to start shell: ${e?.message ?? e}` }));
    }

    const cap = new HeadTail(HEAD_CHARS, TAIL_CHARS);
    const pipes = { stdout: new OutPipe(), stderr: new OutPipe() };
    const notes: string[] = [];
    let binary = false, binBytes = 0, rawBytes = 0, streamed = 0, flooded = false;
    let done = false, timedOut = false, aborted = false;
    let queue: OutputChunk[] = [];
    let batchTimer: NodeJS.Timeout | undefined;

    const flushEmit = () => {
      batchTimer = undefined;
      const q = queue; queue = [];
      if (!o.onOutput) return;
      for (const c of q) {
        if (streamed >= MAX_STREAMED_CHARS) return;
        streamed += c.text.length;
        try { o.onOutput(c); } catch { /* UI errors must not break the command */ }
      }
    };
    const emit = (stream: "stdout" | "stderr", text: string) => {
      if (!text) return;
      cap.add(text);
      if (!o.onOutput) return;
      const last = queue[queue.length - 1];
      if (last && last.stream === stream) last.text += text; else queue.push({ stream, text });
      if (!batchTimer) batchTimer = setTimeout(flushEmit, BATCH_MS);
    };

    let termination: Promise<void> | undefined;
    const terminate = () => {
      // The shell can exit before taskkill finishes. A process starting during the kill can still hold the workspace open.
      termination ??= killTree(child.pid).then(() => {
        if (isWin && Date.now() - t0 < 15_000) return sweepOrphans(child.pid);
      });
    };

    const onData = (stream: "stdout" | "stderr") => (buf: Buffer) => {
      // Once the tree is being killed (timeout / abort) whatever it still prints comes from a dying process: taskkill /T may end a child
      // before its parent, and the parent's next command ("ping ... & echo never") then runs in that window. Never report it.
      if (timedOut || aborted) return;
      rawBytes += buf.length;
      if (rawBytes > MAX_RAW_BYTES && !flooded) {
        flooded = true;
        notes.push("[output flood: more than 128 MB produced; process tree killed]");
        terminate();
      }
      if (binary) { binBytes += buf.length; return; }
      if (buf.includes(0)) { binary = true; binBytes += buf.length; return; }
      emit(stream, pipes[stream].write(buf));
    };
    child.stdout!.on("data", onData("stdout"));
    child.stderr!.on("data", onData("stderr"));

    let exitCode: number | null = null;
    let graceTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = async (rawCode: number | string) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(graceTimer); clearTimeout(killTimer);
      o.signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy(); child.stderr?.destroy();
      emit("stdout", pipes.stdout.end());
      emit("stderr", pipes.stderr.end());
      if (binary) notes.push(`[binary output detected; ${binBytes} bytes suppressed]`);
      clearTimeout(batchTimer);
      flushEmit();
      if (termination) await termination;

      let code: number | string = rawCode;
      if (st) {
        const [rcTxt, cwdTxt, envTxt] = await Promise.all([st.rc, st.cwd, st.env].map((p) => readFile(p, "utf8").catch(() => null)));
        await Promise.all([st.rc, st.cwd, st.env].map((p) => rm(p, { force: true }).catch(() => {})));
        if (!timedOut && !aborted && o.session) {
          const rc = rcTxt === null ? NaN : parseInt(rcTxt.trim(), 10);
          if (Number.isFinite(rc) && typeof code === "number") code = rc;
          if (cwdTxt !== null) {
            const real = await validateCwd(o.session.root, cwdTxt.split(/\r?\n/)[0]);
            if (real) o.session.cwd = real;
            else {
              o.session.cwd = o.session.root;
              notes.push(`[cwd reset: the command ended outside the workspace (${redactSecrets(cwdTxt.trim()).slice(0, 200)}); back at the workspace root]`);
            }
          }
          if (envTxt !== null) {
            const after = new Map<string, string>();
            for (const line of envTxt.split(/\r?\n/)) {
              const i = line.indexOf("=");
              if (i > 0) after.set(line.slice(0, i), line.slice(i + 1));
            }
            applyEnvDelta(o.session, env, after);
          }
        }
      }
      resolve({ code, output: cap.render(), durationMs: Date.now() - t0, timedOut, aborted, binary, notes });
    };

    const kill = (why: "timeout" | "abort") => {
      if (done || timedOut || aborted) return;
      if (why === "timeout") { timedOut = true; notes.push(`[timed out after ${o.timeoutMs / 1000}s; process tree killed]`); }
      else { aborted = true; notes.push("[aborted; process tree killed]"); }
      terminate();
      killTimer = setTimeout(() => void finish(why === "timeout" ? "timeout" : "aborted"), 800);
    };
    const onAbort = () => kill("abort");
    const timer = setTimeout(() => kill("timeout"), o.timeoutMs);
    o.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (e) => { notes.push(`[spawn error: ${e.message}]`); void finish(1); });
    // 'exit' can fire while a detached grandchild still holds the pipes; give the pipes a short grace period, then stop waiting.
    child.on("exit", (code) => {
      exitCode = code;
      if (timedOut || aborted) { void finish(timedOut ? "timeout" : "aborted"); return; }
      graceTimer = setTimeout(() => void finish(exitCode ?? 1), 400);
    });
    child.on("close", (code) => {
      if (timedOut || aborted) { void finish(timedOut ? "timeout" : "aborted"); return; }
      void finish(code ?? exitCode ?? 1);
    });
  });
}

/** Footer + notes appended to the output of a finished command. */
export function formatResult(r: ExecResult, session?: Pick<Session, "root" | "cwd">): string {
  const parts = [r.output.replace(/\s+$/, "")];
  parts.push(...r.notes);
  const secs = (r.durationMs / 1000).toFixed(r.durationMs < 10_000 ? 2 : 1);
  parts.push(`[exit ${r.code} in ${secs}s]`);
  if (session) parts.push(`[cwd: ${relCwd(session)}]`);
  return parts.filter((p) => p !== "").join("\n");
}
