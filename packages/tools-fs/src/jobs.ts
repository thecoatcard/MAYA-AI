import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { relative } from "node:path";
import { buildEnv, buildSpawn, createAnsiStripper, getSession, isWin, killTree, killTreeSync, relCwd, sweepOrphans, shellInfo, workspaceKey, type ShellKind } from "./shell.js";
import { createStreamRedactor } from "./safety.js";

export const MAX_JOBS_PER_WORKSPACE = 5;
const MAX_BUFFER_CHARS = 1024 * 1024;
const MAX_FINISHED_KEPT = 20;
const START_WAIT_MS = 2000;

export type JobStatus = "running" | "exited" | "killed" | "failed";

export interface JobInfo {
  id: string;
  command: string;
  /** Workspace root (realpath). */
  workspace: string;
  /** Directory the job runs in, relative to the workspace ("." = root). */
  cwd: string;
  pid?: number;
  status: JobStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  /** Total characters of output produced so far (= the next cursor). */
  outputLength: number;
}

export type JobEvent =
  | { type: "started"; job: JobInfo }
  | { type: "output"; jobId: string; text: string; cursor: number }
  | { type: "exited"; job: JobInfo };

interface Job {
  info: JobInfo;
  key: string;
  child: ChildProcess;
  chunks: { start: number; text: string }[];
  buffered: number;
  /** Cursor delivered by the last bash_output without an explicit `since`. */
  readCursor: number;
  killRequested: boolean;
  exited: Promise<void>;
}

const jobs = new Map<string, Job>();
const emitter = new EventEmitter();
emitter.setMaxListeners(50);
let counter = 0;
let exitHookInstalled = false;

/** Subscribe to job events (started / output / exited). Returns an unsubscribe function. */
export function onJobEvent(cb: (e: JobEvent) => void): () => void {
  emitter.on("job", cb);
  return () => emitter.off("job", cb);
}
const fire = (e: JobEvent) => { try { emitter.emit("job", e); } catch { /* listener errors are theirs */ } };

function snapshot(j: Job): JobInfo { return { ...j.info }; }

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const j of jobs.values()) if (j.info.status === "running") killTreeSync(j.child.pid);
  });
}

function pushOutput(j: Job, text: string): void {
  if (!text) return;
  j.chunks.push({ start: j.info.outputLength, text });
  j.info.outputLength += text.length;
  j.buffered += text.length;
  while (j.buffered > MAX_BUFFER_CHARS && j.chunks.length > 1) j.buffered -= j.chunks.shift()!.text.length;
  if (j.buffered > MAX_BUFFER_CHARS && j.chunks.length === 1) {
    const c = j.chunks[0];
    const drop = j.buffered - MAX_BUFFER_CHARS;
    j.chunks[0] = { start: c.start + drop, text: c.text.slice(drop) };
    j.buffered = MAX_BUFFER_CHARS;
  }
  fire({ type: "output", jobId: j.info.id, text, cursor: j.info.outputLength });
}

export interface StartJobOptions { workspace: string; shell?: ShellKind }

/** Start a command detached from the call. Throws when the workspace already has MAX_JOBS_PER_WORKSPACE running jobs. */
export async function startJob(command: string, o: StartJobOptions): Promise<JobInfo> {
  const session = await getSession(o.workspace);
  const key = await workspaceKey(o.workspace);
  const running = [...jobs.values()].filter((j) => j.key === key && j.info.status === "running").length;
  if (running >= MAX_JOBS_PER_WORKSPACE) {
    throw new Error(`Too many background jobs (${running}/${MAX_JOBS_PER_WORKSPACE}). Stop one with bash_kill first (see bash_jobs).`);
  }
  installExitHook();
  const info = shellInfo(o.shell);
  const spec = buildSpawn(info, command, null);
  const id = `job${++counter}`;
  const child = spawn(spec.exe, spec.args, {
    cwd: session.cwd, env: buildEnv(session), windowsHide: true, detached: !isWin,
    stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: spec.verbatim,
  });
  // Background jobs must not keep the host process alive on their own.
  child.unref();
  (child.stdout as any)?.unref?.();
  (child.stderr as any)?.unref?.();

  let resolveExited!: () => void;
  const exited = new Promise<void>((r) => { resolveExited = r; });
  const job: Job = {
    key, child, chunks: [], buffered: 0, readCursor: 0, killRequested: false, exited,
    info: {
      id, command, workspace: session.root, cwd: relCwd(session), pid: child.pid, status: "running",
      exitCode: null, startedAt: Date.now(), outputLength: 0,
    },
  };
  jobs.set(id, job);
  pruneFinished();

  const mkPipe = () => ({ dec: new StringDecoder("utf8"), ansi: createAnsiStripper(), red: createStreamRedactor() });
  const pipes = [mkPipe(), mkPipe()];
  let binary = false;
  const feed = (p: ReturnType<typeof mkPipe>) => (buf: Buffer) => {
    if (binary) return;
    if (buf.includes(0)) { binary = true; pushOutput(job, "[binary output detected; suppressed]\n"); return; }
    pushOutput(job, p.red.push(p.ansi.push(p.dec.write(buf))));
  };
  child.stdout!.on("data", feed(pipes[0]));
  child.stderr!.on("data", feed(pipes[1]));

  let finished = false;
  const finish = (code: number | null) => {
    if (finished) return;
    finished = true;
    for (const p of pipes) pushOutput(job, p.red.push(p.ansi.push(p.dec.end()) + p.ansi.end()) + p.red.flush());
    job.info.exitCode = code;
    job.info.status = job.killRequested ? "killed" : code === 0 || code === null ? "exited" : "exited";
    job.info.endedAt = Date.now();
    resolveExited();
    fire({ type: "exited", job: snapshot(job) });
  };
  child.on("error", (e) => {
    pushOutput(job, `[spawn error: ${e.message}]\n`);
    job.info.status = "failed";
    finish(1);
    job.info.status = "failed";
  });
  child.on("exit", (code) => { setTimeout(() => finish(code), 300).unref(); });
  child.on("close", (code) => finish(code));
  fire({ type: "started", job: snapshot(job) });
  return snapshot(job);
}

function pruneFinished(): void {
  const done = [...jobs.values()].filter((j) => j.info.status !== "running");
  for (const j of done.slice(0, Math.max(0, done.length - MAX_FINISHED_KEPT))) jobs.delete(j.info.id);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait up to `ms` for the job to exit or produce its first output burst (used to return the first ~2 s of output on start). */
export async function waitForStart(id: string, ms = START_WAIT_MS): Promise<void> {
  const j = jobs.get(id);
  if (!j) return;
  await Promise.race([j.exited, sleep(ms)]);
}

export interface JobOutput {
  id: string;
  command: string;
  text: string;
  /** Pass as `since` next time to get only newer output. */
  cursor: number;
  /** Characters lost because they fell out of the 1 MB ring before being read. */
  dropped: number;
  status: JobStatus;
  exitCode: number | null;
}

/** Output of a job since `since` (a cursor from a previous call). Omit `since` to read what has not been read through the bash_output tool yet. */
export function jobOutput(id: string, since?: number, workspaceKeyFilter?: string): JobOutput | undefined {
  const j = jobs.get(id);
  if (!j || (workspaceKeyFilter !== undefined && j.key !== workspaceKeyFilter)) return undefined;
  const explicit = since !== undefined;
  let from = explicit ? Math.max(0, since!) : j.readCursor;
  const first = j.chunks.length ? j.chunks[0].start : j.info.outputLength;
  let dropped = 0;
  if (from < first) { dropped = first - from; from = first; }
  let text = "";
  for (const c of j.chunks) {
    const end = c.start + c.text.length;
    if (end <= from) continue;
    text += c.start >= from ? c.text : c.text.slice(from - c.start);
  }
  if (!explicit) j.readCursor = j.info.outputLength;
  return { id, command: j.info.command, text, cursor: j.info.outputLength, dropped, status: j.info.status, exitCode: j.info.exitCode };
}

/** All jobs (optionally only those of one workspace path), newest last. */
export function listJobs(workspace?: string, key?: string): JobInfo[] {
  void workspace; void relative;
  return [...jobs.values()].filter((j) => key === undefined || j.key === key).map(snapshot);
}

export async function listJobsFor(workspace: string): Promise<JobInfo[]> {
  return listJobs(undefined, await workspaceKey(workspace));
}

/** Kill a job's process tree. Resolves with the final info (undefined when the job is unknown). */
export async function killJob(id: string, key?: string): Promise<JobInfo | undefined> {
  const j = jobs.get(id);
  if (!j || (key !== undefined && j.key !== key)) return undefined;
  if (j.info.status === "running") {
    j.killRequested = true;
    await Promise.all([killTree(j.child.pid), Promise.race([j.exited, sleep(3000)])]);
    // A just-started job may have spawned a child while the tree was being killed.
    if (Date.now() - j.info.startedAt < 15_000) await sweepOrphans(j.child.pid);
  }
  return snapshot(j);
}

/** Kill every running job (all workspaces, or only the given workspace). Call when a session/workspace ends. */
export async function shutdownJobs(workspace?: string): Promise<void> {
  const key = workspace ? await workspaceKey(workspace) : undefined;
  const targets = [...jobs.values()].filter((j) => j.info.status === "running" && (key === undefined || j.key === key));
  await Promise.all(targets.map((j) => killJob(j.info.id)));
}

/** Test helper: forget finished jobs. */
export function clearFinishedJobs(): void {
  for (const [id, j] of jobs) if (j.info.status !== "running") jobs.delete(id);
}
