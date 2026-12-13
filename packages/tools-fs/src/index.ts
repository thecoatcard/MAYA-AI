import { z } from "zod";
import { createReadStream } from "node:fs";
import { glob, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Tool } from "@coatcard/core";
import { redactSecrets, resolveInside, isSensitivePath } from "./safety.js";
import { classifyCommand } from "./classify.js";
import { executeCommand, formatResult, getSession, MAX_OUTPUT, relCwd, shellInfo, workspaceKey, buildEnv, type ExecResult, type ShellKind } from "./shell.js";
import { jobOutput, killJob, listJobsFor, startJob, waitForStart, type JobInfo, type JobOutput } from "./jobs.js";
import { grepFiles } from "./search.js";

export { redactSecrets, resolveInside, scrubEnv, insideLexical, isSecretEnvName, isSensitivePath, createStreamRedactor } from "./safety.js";
export * from "./mentions.js";
export * from "./suggest.js";
export * from "./commands.js";
export { classifyCommand, type Classification, type CmdRisk } from "./classify.js";
export { shellInfo, stripAnsi, resetSession, getSession, type ShellInfo, type ShellKind } from "./shell.js";
export {
  listJobs, listJobsFor, jobOutput, killJob, shutdownJobs, onJobEvent, startJob, MAX_JOBS_PER_WORKSPACE,
  type JobInfo, type JobEvent, type JobOutput, type JobStatus,
} from "./jobs.js";

const MAX_READ_BYTES = 256 * 1024; // returned to the model
const MAX_EDIT_BYTES = 5 * 1024 * 1024;
const MAX_WRITE_CHARS = 5 * 1024 * 1024;
const MAX_GLOB = 500;
const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;

function denySensitive(path: string): void {
  if (isSensitivePath(path)) throw new Error("This path may contain secrets and cannot be read. Ask the user for the specific non-secret value needed.");
}

// ---------------------------------------------------------------- read_file

async function readRange(abs: string, path: string, offset: number, limit: number | undefined, numbers: boolean): Promise<string> {
  const fh = await open(abs, "r");
  try {
    const head = Buffer.alloc(8000);
    const { bytesRead } = await fh.read(head, 0, 8000, 0);
    if (head.subarray(0, bytesRead).includes(0)) throw new Error(`Binary file refused: ${path}`);
  } finally { await fh.close(); }
  const rl = createInterface({ input: createReadStream(abs, { encoding: "utf8" }), crlfDelay: Infinity });
  const out: string[] = [];
  let n = 0, chars = 0, lastShown = 0, capped = false;
  for await (const line of rl) {
    n++;
    if (n < offset) continue;
    if (capped || (limit !== undefined && out.length >= limit)) continue; // keep counting for the total
    const row = numbers ? `${n}\t${line}` : line;
    if (chars + row.length > MAX_READ_BYTES) { capped = true; continue; }
    chars += row.length + 1;
    out.push(row);
    lastShown = n;
  }
  const total = n;
  if (!out.length) return offset > total ? `[offset ${offset} is beyond the end of the file (${total} lines)]` : "";
  let note = `[lines ${offset}-${lastShown} of ${total}`;
  if (lastShown < total) note += `; continue with offset=${lastShown + 1}`;
  note += capped ? "; output size limit reached]" : "]";
  return redactSecrets(out.join("\n")) + "\n" + note;
}

const readFileTool: Tool = {
  name: "read_file",
  description:
    `Read a text file (relative to the working directory). Without options, files larger than ${MAX_READ_BYTES / 1024} KiB are truncated; binary files are refused. ` +
    "For big files read a range: offset (1-based start line) and limit (number of lines); line_numbers=true prefixes each line with its number.",
  risk: "read",
  schema: z.object({
    path: z.string(),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).optional(),
    line_numbers: z.boolean().optional(),
  }),
  async run({ path, offset, limit, line_numbers }, { cwd }) {
    const abs = await resolveInside(cwd, path);
    denySensitive(abs);
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (offset !== undefined || limit !== undefined || line_numbers) return readRange(abs, path, offset ?? 1, limit, !!line_numbers);
    const fh = await open(abs, "r");
    try {
      const len = Math.min(st.size, MAX_READ_BYTES);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      const data = buf.subarray(0, bytesRead);
      if (data.subarray(0, 8000).includes(0)) throw new Error(`Binary file refused: ${path}`);
      const text = redactSecrets(data.toString("utf8"));
      return st.size > MAX_READ_BYTES
        ? `${text}\n[truncated: showing first ${MAX_READ_BYTES} of ${st.size} bytes; use offset/limit to read other parts]`
        : text;
    } finally {
      await fh.close();
    }
  },
};

// ---------------------------------------------------------------- glob / grep

/** Reject patterns that could reach outside the working directory. */
function checkPattern(pattern: string): void {
  if (pattern.includes("\0")) throw new Error("Invalid pattern");
  if (isAbsolute(pattern) || /^[a-zA-Z]:/.test(pattern) || pattern.startsWith("\\\\") || pattern.startsWith("/")) {
    throw new Error(`Glob pattern must be relative: ${pattern}`);
  }
  if (pattern.split(/[\\/]+/).some((seg) => seg === "..")) throw new Error(`Glob pattern may not contain '..': ${pattern}`);
}

const globTool: Tool = {
  name: "glob",
  description:
    `List files matching a glob pattern relative to the working directory, e.g. src/**/*.ts (** matches any depth). ` +
    `Returns relative paths, most recently modified first (max ${MAX_GLOB}; node_modules and .git skipped).`,
  risk: "read",
  schema: z.object({ pattern: z.string() }),
  async run({ pattern }, { cwd }) {
    checkPattern(pattern);
    const found: string[] = [];
    const skip = (n: any) => {
      const name = typeof n === "string" ? n : n?.name;
      return name === "node_modules" || name === ".git";
    };
    const SCAN_CAP = 20_000;
    let scanCapped = false;
    for await (const f of glob(pattern, { cwd, exclude: skip as any })) {
      const rel = String(f);
      if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
      if (isSensitivePath(rel)) continue;
      if (found.length >= SCAN_CAP) { scanCapped = true; break; }
      found.push(rel.split(sep).join("/"));
    }
    const withTime = await Promise.all(found.map(async (rel) => ({ rel, t: (await stat(resolve(cwd, rel)).catch(() => null))?.mtimeMs ?? 0 })));
    withTime.sort((a, b) => b.t - a.t || (a.rel < b.rel ? -1 : 1));
    const truncated = withTime.length > MAX_GLOB || scanCapped;
    const list = withTime.slice(0, MAX_GLOB).map((x) => x.rel);
    return (list.join("\n") || "(no matches)") + (truncated ? `\n[truncated at ${MAX_GLOB} results]` : "");
  },
};

const grepTool: Tool = {
  name: "grep",
  description:
    "Search file contents with a regular expression (pure Node, no shell). Returns `path:line: text` rows. " +
    "path = file or directory (default: working directory); glob filters files (e.g. *.ts or src/**/*.tsx); " +
    "node_modules, .git, dist, build and .gitignore'd files are skipped; binary and >2 MB files are skipped. Default 100 results (max 500).",
  risk: "read",
  schema: z.object({
    pattern: z.string().min(1),
    path: z.string().optional(),
    glob: z.string().optional(),
    ignore_case: z.boolean().optional(),
    max_results: z.number().int().min(1).max(500).optional(),
  }),
  async run({ pattern, path, glob: g, ignore_case, max_results }, { cwd }) {
    const target = await resolveInside(cwd, path ?? ".");
    if (isSensitivePath(target)) denySensitive(target);
    return grepFiles({ pattern, target, cwd, glob: g, ignoreCase: ignore_case, maxResults: max_results ?? 100 });
  },
};

// ---------------------------------------------------------------- write / edit

const touchPath = (p: string, cwd: string) => resolve(cwd, p);

const writeFileTool: Tool = {
  name: "write_file",
  description:
    "Create a file, or fully overwrite an existing one. Overwriting an existing file requires overwrite=true " +
    "(prefer edit_file for changes; read the file first).",
  risk: "write",
  schema: z.object({ path: z.string(), content: z.string(), overwrite: z.boolean().optional() }),
  touches: ({ path }, { cwd }) => [touchPath(path, cwd)],
  async run({ path, content, overwrite }, { cwd }) {
    if (content.length > MAX_WRITE_CHARS) throw new Error(`Content too large (${content.length} chars, max ${MAX_WRITE_CHARS})`);
    const abs = await resolveInside(cwd, path);
    const existing = await stat(abs).then((s) => s, () => null);
    if (existing && !existing.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (existing && !overwrite) {
      throw new Error(`${path} already exists (${existing.size} bytes). Read it, then use edit_file, or pass overwrite=true to replace it entirely.`);
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    return `${existing ? "Overwrote" : "Wrote"} ${content.length} chars to ${path}`;
  },
};

const editFileTool: Tool = {
  name: "edit_file",
  description: "Replace one exact occurrence of old_string with new_string. Fails if old_string is missing or not unique.",
  risk: "write",
  schema: z.object({ path: z.string(), old_string: z.string().min(1), new_string: z.string() }),
  touches: ({ path }, { cwd }) => [touchPath(path, cwd)],
  async run({ path, old_string, new_string }, { cwd }) {
    const abs = await resolveInside(cwd, path);
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (st.size > MAX_EDIT_BYTES) throw new Error(`File too large to edit (${st.size} bytes)`);
    const text = await readFile(abs, "utf8");
    const count = text.split(old_string).length - 1;
    if (count !== 1) throw new Error(`old_string must match exactly once, found ${count}`);
    await writeFile(abs, text.replace(old_string, () => new_string));
    return `Edited ${path}`;
  },
};

// ---------------------------------------------------------------- bash

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  shell?: ShellKind;
  onOutput?: (c: { stream: "stdout" | "stderr"; text: string }) => void;
}

/** Stateless one-shot run (no persistent session): scrubbed env, tree-kill on timeout/abort, head+tail capped output. Never rejects. */
export async function runShell(command: string, o: RunOptions): Promise<string> {
  const r = await executeCommand(command, { ...o, env: o.env ?? buildEnv() });
  return formatResult(r);
}

/** Run a command in the persistent session of `workspace` (cwd and simple env changes carry over). */
export async function runInSession(
  command: string,
  o: { workspace: string; signal?: AbortSignal; timeoutMs?: number; shell?: ShellKind; onOutput?: RunOptions["onOutput"] },
): Promise<{ result: ExecResult; text: string; cwd: string }> {
  const session = await getSession(o.workspace);
  const result = await executeCommand(command, {
    cwd: session.cwd, signal: o.signal, timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_S * 1000, shell: o.shell, onOutput: o.onOutput, session,
  });
  return { result, text: formatResult(result, session), cwd: relCwd(session) };
}

function describeBash(): string {
  const s = shellInfo();
  return (
    `Run a shell command in the workspace. Shell on this machine: ${s.name}. ${s.hint} ` +
    `The session persists: the working directory (cd) and simple env var changes carry over between calls; results end with [exit N in Ns] and [cwd: ...]. ` +
    `stdin is closed, so commands must NOT be interactive: pass non-interactive flags (--yes, -y, --no-input, --force) instead of waiting for a prompt. ` +
    `Default ${DEFAULT_TIMEOUT_S}s timeout (timeout_seconds, max ${MAX_TIMEOUT_S}); the whole process tree is killed on timeout. ` +
    `Output is ANSI-free, secrets are redacted, and anything over ${MAX_OUTPUT} chars keeps the head and tail. ` +
    `For dev servers, watchers or long builds set run_in_background=true: it returns a job id plus the first ~2 s of output; then use bash_output / bash_jobs / bash_kill. ` +
    `Credentials (API keys, tokens, passwords) are NOT available in the environment. Prefer read_file/grep/glob over cat/grep/find for reading code.`
  );
}

const bashTool: Tool = {
  name: "bash",
  get description() { return describeBash(); },
  risk: "write",
  schema: z.object({
    command: z.string().min(1),
    timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_S).optional(),
    run_in_background: z.boolean().optional(),
  }),
  riskFor: ({ command, run_in_background }) => {
    const c = classifyCommand(command);
    return run_in_background && c.risk === "read" ? "write" : c.risk;
  },
  async run({ command, timeout_seconds, run_in_background }, ctx) {
    if (run_in_background) {
      const info = await startJob(command, { workspace: ctx.cwd });
      await waitForStart(info.id);
      const out = jobOutput(info.id)!;
      return formatJobStart(info, out);
    }
    return (await runInSession(command, {
      workspace: ctx.cwd, signal: ctx.signal, timeoutMs: (timeout_seconds ?? DEFAULT_TIMEOUT_S) * 1000, onOutput: ctx.onOutput,
    })).text;
  },
};

function statusLine(status: string, code: number | null): string {
  return status === "running" ? "running" : status === "killed" ? `killed (exit ${code ?? "?"})` : `exited with code ${code ?? "?"}`;
}

function formatJobStart(info: JobInfo, out: JobOutput): string {
  return [
    `Started background job ${info.id} (pid ${info.pid ?? "?"}): ${info.command}`,
    out.text.replace(/\s+$/, "") || "(no output yet)",
    `[status: ${statusLine(out.status, out.exitCode)}; cursor: ${out.cursor}]`,
    `Use bash_output {job_id:"${info.id}"} to read new output and bash_kill {job_id:"${info.id}"} to stop it.`,
  ].join("\n");
}

const bashOutputTool: Tool = {
  name: "bash_output",
  description:
    "Read new output of a background job started with bash run_in_background. Without `since` it returns what you have not read yet; " +
    "pass `since` (a cursor from a previous result) to re-read from there. Also reports status and exit code.",
  risk: "read",
  schema: z.object({ job_id: z.string(), since: z.number().int().min(0).optional() }),
  async run({ job_id, since }, { cwd }) {
    const out = jobOutput(job_id, since, await workspaceKey(cwd));
    if (!out) throw new Error(`Unknown job: ${job_id} (see bash_jobs)`);
    return [
      out.dropped ? `[${out.dropped} chars of older output were dropped from the 1 MB buffer]` : "",
      out.text.replace(/\s+$/, "") || "(no new output)",
      `[status: ${statusLine(out.status, out.exitCode)}; cursor: ${out.cursor}]`,
    ].filter(Boolean).join("\n");
  },
};

const bashJobsTool: Tool = {
  name: "bash_jobs",
  description: "List background jobs of this workspace with status, exit code and output size.",
  risk: "read",
  schema: z.object({}),
  async run(_args, { cwd }) {
    const jobs = await listJobsFor(cwd);
    if (!jobs.length) return "(no background jobs)";
    return jobs
      .map((j) => `${j.id}  ${statusLine(j.status, j.exitCode)}  pid ${j.pid ?? "?"}  cwd ${j.cwd}  output ${j.outputLength} chars  $ ${j.command}`)
      .join("\n");
  },
};

const bashKillTool: Tool = {
  name: "bash_kill",
  description: "Kill a background job and its whole process tree.",
  risk: "write",
  schema: z.object({ job_id: z.string() }),
  async run({ job_id }, { cwd }) {
    const info = await killJob(job_id, await workspaceKey(cwd));
    if (!info) throw new Error(`Unknown job: ${job_id} (see bash_jobs)`);
    return `Job ${job_id}: ${statusLine(info.status, info.exitCode)}`;
  },
};

export const fsTools: Tool[] = [
  readFileTool, globTool, grepTool, writeFileTool, editFileTool, bashTool, bashOutputTool, bashJobsTool, bashKillTool,
];

void relative;
export * from "./workspace-file-pilot.js";
