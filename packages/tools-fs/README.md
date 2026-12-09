# @coatcard/tools-fs

File and terminal tools for the agent: `read_file`, `glob`, `grep`, `write_file`, `edit_file`, `bash`, `bash_output`, `bash_jobs`, `bash_kill`.
Everything is path-guarded to the workspace (symlinks/junctions resolved), secrets are scrubbed from the child env and redacted from all output.

## bash: persistent session

`bash` runs each command in a fresh shell process but keeps a **session per workspace** (keyed by realpath):

- The working directory carries over. The command is wrapped so the final cwd is written to a private state file; it is validated to stay
  inside the workspace (otherwise reset to the root and the result says so) and shown in the result footer: `[exit 0 in 1.2s]` / `[cwd: sub/dir]`.
- Exported env var changes carry over (env diff: `$env:X='y'`, `export X=y`, `set X=y`, and removals). Secret-looking names/values are never persisted.
- Shell: Windows prefers `pwsh`, then `powershell.exe` (`-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`), then `cmd.exe`;
  elsewhere `/bin/bash -lc`, else `/bin/sh`. Override with `COATCARD_SHELL=pwsh|powershell|cmd|bash|sh` (bash/sh override is ignored on Windows).
  `cmd.exe` is a best-effort fallback (single-line commands).
- `shellInfo()` returns `{kind, exe, name, hint, summary}`; put `summary` in the system prompt. The tool description already states the shell and syntax hints.
- Args: `command`, `timeout_seconds` (default 120, max 600), `run_in_background`. stdin is closed, `CI=1 NO_COLOR=1 TERM=dumb`, ANSI stripped, UTF-8, binary output detected.
- Output is truncated head+tail at 20k chars. `ctx.onOutput({stream, text})` receives redacted, batched (~75 ms) chunks while it runs.
- Risk: `bash.riskFor(args)` uses `classifyCommand`. `touches` is implemented for `write_file`/`edit_file`.

### classifyCommand(command, shell?)

Returns `{risk: 'read'|'write'|'destructive', reason, prefix, compound}`. A small quote/operator-aware tokenizer; unknown or unparseable input is never `read`.
`prefix` is the normalised first 1-2 words (`npm test`, `git commit`, `rm`) of the first non-`cd` statement for allow-prefix rules; `compound` is true for
chains/pipes/substitutions (an allow rule should not silently cover those).

## Background jobs (API for the sidecar)

```ts
import { startJob, listJobs, listJobsFor, jobOutput, killJob, shutdownJobs, onJobEvent } from "@coatcard/tools-fs";
const off = onJobEvent((e) => { /* {type:'started', job} | {type:'output', jobId, text, cursor} | {type:'exited', job} */ });
const job = await startJob("npm run dev", { workspace });          // throws when 5 jobs already run in that workspace
const out = jobOutput(job.id, cursor?);                              // {text, cursor, dropped, status, exitCode}; omit cursor = unread output only
await killJob(job.id);                                               // kills the process tree, resolves JobInfo
await shutdownJobs(workspace?);                                      // call when the workspace/session ends; also runs on process 'exit'
```

Model tools: `bash {run_in_background:true}` returns the job id + first ~2 s of output; `bash_output {job_id, since?}`, `bash_jobs {}`, `bash_kill {job_id}`.
Per job: 1 MB redacted ring buffer, max 5 running per workspace, finished jobs pruned after 20. Jobs do not keep the host process alive; the host should still call `shutdownJobs()`
(a hard kill of the host cannot run exit hooks).

## File tools

- `read_file {path, offset?, limit?, line_numbers?}`: line ranges with a `[lines a-b of N; continue with offset=...]` note.
- `glob {pattern}`: `**` supported, relative paths, newest first, max 500.
- `grep {pattern, path?, glob?, ignore_case?, max_results?}`: pure Node, `path:line: text`; skips node_modules/.git/dist/build and `.gitignore`d files, binaries, files over 2 MB,
  symlinks; regex length-limited, nested quantifiers rejected, and each file is matched in a `vm` context with a 2 s timeout.
