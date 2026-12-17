# @coatcard/desktop

Voice-first desktop app. Electron shell + React/Vite UI + Node sidecar hosting the TS core.
Packaged Coatcard uses AI Magic sign-in for model service and in-app Connected Apps for Composio. The renderer never receives session credentials.

```
renderer (React) <-- preload bridge (window.coatcard) / IPC --> Electron main --stdio JSON lines--> sidecar/server.ts --> core + voice
```

Protocol: one JSON object per line. Requests `{id?,method,params}`; responses `{id,result}` or `{id,error}`; events `{event,data}`.
Every non-read tool call becomes an on-screen card; only a button click can approve it. All params are zod-validated (unknown methods and bad params return `{id,error}`); everything leaving the sidecar is secret-redacted.
Timestamps are ISO-8601 strings.

## RPC reference

### Chat
| Method | Params | Result |
|---|---|---|
| `chat.send` | `{text, thinking?}` | `{ok:true}` (the turn runs in the background). `thinking:true` keeps the same preferred model list and only appends a "reason step by step" system hint. A session is created lazily if none is active. |
| `chat.abort` | `{}` | `{ok:true}`; aborts the running turn and denies pending text-chat permission cards |

Events for a turn: `text.delta {text}` (stream chunks) -> `text {text}` (once per model reply, i.e. after each streamed reply and before its tool calls) -> `tool {name,args,status}` (`run|denied|error`) -> `todos {todos}` -> ... -> `chat.done {}` **exactly once** when the turn has fully finished (after the final reply, after an error, or after `chat.abort`; the session has been saved by then). `text.reset {}` means "discard the text streamed so far for this reply" (a model failover restarted it). Failures emit `error {message}` before `chat.done`.
Live work panel events (additive; all carry the turn's `turnId`):
- `turn.start {turnId,startedAt}` first thing of a turn; `turn.end {turnId,endedAt,steps,turns,outputTokens,tokensPerSec}` just before `chat.done`. `turns` = model replies; `outputTokens` = sum of reported output+thought tokens per reply (estimated chars/4 when the provider reports none); `tokensPerSec` = outputTokens / model seconds, 1 decimal, `0` when unknown. Any step still `running` at the end (abort/error) is closed as `error` first.
- `step {turnId,id,kind:"thinking"|"tool",tool?,title,detail?,status:"running"|"done"|"error"|"denied",startedAt,endedAt?}` is emitted when a step starts and again on every change (same `id`). Thinking: one step per model reply that produced thought summaries (`title:"Thinking"`, `detail` = thought summary so far, throttled while streaming, final on completion). Tool: `id` = the model's call id, `tool`/`title` = tool name, `detail` = redacted primary arg (path/query/command, 200 chars max; never file contents). The step opens before the permission prompt, so waiting for permission counts toward its duration; `denied` = the user refused.
- `text.delta`, `text` and `tool` events also carry `turnId`. `sessions.load` is unchanged (steps are not persisted).
- Voice tool calls emit `step` with `turnId:"voice"` and `id:"<name>-<n>"` (no `turn.start`/`turn.end`). Task runs are unchanged.
- `chat.send {thinking:true}` also asks the model for a higher thinking budget (thought summaries are always requested; a model that rejects thinking config is retried without it automatically). Activity log: one extra `tool ... done` entry when a tool succeeds.

Permissions: `permission.request {id,tool,risk,args,preview?,taskId?}` / `permission.cancel {id}`; answer with `permission.reply {id,decision:"allow"|"allow-always"|"deny"|"revise",feedback?:{text:string(1..2000),scope?:"content"|"design"|"both"}}` (`revise` requires `feedback.text`, does not run the tool, and makes the model rework and ask again; not available for voice requests; shows in the work log as a `denied` step with detail "Revision requested: ..."). When the tool supports edits the request also carries `editable` (e.g. `["format","theme","accent"]`; the original values are in `args`). `permission.preview {id,patch:{format?:"plain"|"professional"|"custom",theme?:"indigo"|"emerald"|"slate"|"sunset",accent?:"#rrggbb"}}` returns `{preview}` re-rendered deterministically with the patch merged (cumulative; no model call, no events); an empty patch `{}` resets to the original; the stored patch is applied when you reply `allow`/`allow-always`; unknown/answered ids, unknown keys or a non-editable tool are errors. `preview` (optional, email tools): `{kind:"email",from?,to,cc?,subject,html?,text,attachments?,note?}`, html capped at 300 KB; render `html` in a sandboxed iframe (`srcdoc`, no scripts) and fall back to `text`. `gmail_preview` additionally emits `tool.preview {preview,turnId?|taskId?}`.

### Questions (`ask_user`: the AI asks the user when it is unsure)
| Method | Params | Result |
|---|---|---|
| `question.reply` | `{id, answer}` with `answer` = `{selected?:string[], text?:string}` or `{cancelled:true}` | `{ok:true}`. Errors (question stays pending): unknown or already answered `id`; empty answer; `text` when `allowFreeText` is false; more than one `selected` on a single-select question; a `selected` value that is not an offered option `value` (or `label` when it has no value) unless free text is allowed. Caps: 12 selections of 200 chars, text 4000 chars. |

Event `question.request {id, turnId?, taskId?, header?, question, options?:[{label,description?,value?}], multiSelect?, allowFreeText, placeholder?, defaultValue?}` (`turnId:"voice"` for voice; `taskId` for background tasks). The matching tool step (`ask_user`, `status:"running"`) stays open while the question waits, so its duration includes the wait. Event `question.cancel {id}` means the question was abandoned: drop the card (the agent already got `{cancelled:true}`, i.e. "user skipped"). It fires on `chat.abort`, turn end/error, `task.cancel`/task end, `voice.stop`/voice close, `workspace.set` (voice), `client.gone` and shutdown. Up to 5 questions can be pending (extra ones are skipped automatically); a question open for 24 h is cancelled. There is no shorter timeout. A task with a pending question gets `status:"waiting-input"` (and `waitingForUser:true`), cleared on answer/cancel, in `task.update`. Voice sessions get `ask_user` as a Live tool; the answer comes from the UI, never from speech. Activity log: `tool` entries `ask_user: <question>` with status `waiting` then `answered`/`skipped`/`cancelled`.

### Codebase index (RAG)
| Method | Params | Result |
|---|---|---|
| `rag.status` | `{}` | `{cwd, state:"idle"\|"indexing"\|"disabled"\|"refused", files?, chunks?, embedded?, provider?, message?}` |

Event `rag.status` (same shape) when the workspace opens, on every `workspace.set`, throttled while indexing, and when indexing finishes: show "Indexed N chunks" from `chunks` when `idle`. `disabled` = `COATCARD_RAG=off`; `refused` = the workspace guard declined (home/Documents/root folders, more than 50k files) with the reason in `message`; neither is an `error` event. Indexing is incremental and runs in the background; switching folders stops the previous run. The agents get `search_codebase`, `index_status`, `reindex`, `rag_scope` (the last two ask for permission); keyword-only search works without embeddings. See `packages/rag/README.md`.

### Permission modes, plan mode, and project info
Mode is per workspace (`<cwd>/.coatcard/settings.json` `{mode}`; `manual`, `auto-edit`, `plan` persist, **`allow-all` never does**: every start begins in the saved mode or `manual`). Switching workspace loads that workspace's mode.
| Mode | Behaviour |
|---|---|
| `manual` | read tools run; every write/command asks (default) |
| `auto-edit` | file-edit tools (`write_file`, `edit_file`, office `create_*`/`merge_pdf`, rag `reindex`) are auto-approved when every touched path is inside the workspace; `bash` only when its per-call risk (`riskFor`) is `read` (e.g. `git status`); everything else asks |
| `allow-all` | Auto-approves most tool calls, including external and destructive actions. Composio account actions still ask for review. The UI asks for explicit confirmation before enabling the mode. |
| `plan` | read-only: only read-risk tools, `ask_user`, `spawn_agent`, rag search and `exit_plan_mode`. Any write/exec/external call returns the tool error "Plan mode is active: only read-only tools are allowed. Finish exploring, then call exit_plan_mode with your plan." **without any permission prompt** |

| Method | Params | Result |
|---|---|---|
| `mode.get` | `{}` | `{mode, persisted}` (`persisted:false` only for `allow-all`) |
| `mode.set` | `{mode}` | `{mode}`; emits `mode`; saved to settings.json unless `allow-all`. Allowed at any time (also during a turn). Leaving `plan` by hand cancels a pending plan card |
| `plan.reply` | `{id, decision:"approve-auto-edit"\|"approve-manual"\|"revise"\|"reject", feedback?:string(<=2000)}` | `{ok:true}`; unknown/duplicate id = error; `revise` requires `feedback` |
| `project.info` | `{refresh?:boolean}` | `{cwd,os,shell,git?:{branch,ahead?,behind?,staged,modified,untracked,deleted,conflicts,clean},packageManager?,packageName?,scripts?[],languages[],frameworks[],hasTests,text}`; `text` is the ~1.5 KB block the model sees (counts only, never file names or secrets) |

Events: `mode {mode, reason?:"user"|"plan-approved"|"startup"}`; `plan.request {id, turnId?|taskId?, plan(markdown<=20000)}` and `plan.cancel {id}` (abort, shutdown, workspace switch, leaving plan mode by hand; the tool then sees a rejection). `step` events carry optional `approvedBy:"mode:auto-edit"|"mode:allow-all"|"rule"|"user"` (absent for plain read tools) so the work log can say why a tool ran without a prompt. `permission.request` additionally carries `risk` = the effective per-call risk and, for shell commands that can get a prefix rule, `prefix` (e.g. `"git diff"`); answer `permission.reply {decision:"allow-prefix", prefix?}` to remember it for the workspace (`<cwd>/.coatcard/permissions.json`; never offered for destructive/external calls, never matches chained commands). `allow-always` is still never honoured for shell tools.
Tasks run with a snapshot of the mode active when they started (later mode changes do not affect them; a task started in plan mode cannot write). Voice sessions use the live mode. The project context is computed once per workspace open (and on `project.info {refresh:true}`) and read by the next model call.

### Workspace
| Method | Params | Result |
|---|---|---|
| `workspace.get` | `{}` | `{cwd,name,recent:[{path,name}]}` |
| `workspace.set` | `{path}` | same shape. `path` must be an absolute, existing directory. Rejected with an error while a chat or task is running. Rebinds the text agent, tools, voice context (a running voice session is closed with `voice.closed {reason:"workspace changed"}`), session storage and tasks. Emits `workspace {cwd,name}` and `session {id:null,title:""}`. |

Default folder: `COATCARD_CWD` or the process cwd. The recent list (max 8) is stored in `workspace.json` in the Electron userData dir (`COATCARD_USER_DATA`) or, for `dev:web`, `~/.coatcard-desktop/`.

### Sessions (per workspace, `<cwd>/.coatcard/sessions/<id>.json`)
| Method | Params | Result |
|---|---|---|
| `sessions.list` | `{}` | `[{id,title,updatedAt,messageCount}]` newest first. Title = first user message (60 chars) unless renamed. `messageCount` counts history entries (tool results included). |
| `sessions.load` | `{id}` | `{id,title,messages:[{role:"user"\|"model",text}]}` (text parts only); also becomes the active agent history (repaired). Rejected while a chat runs. |
| `sessions.new` | `{}` | `{id}` (the file is created at the first save). Rejected while a chat runs. |
| `sessions.delete` | `{id}` | `{ok:true}` |
| `sessions.rename` | `{id,title}` | `{ok:true}` (stored as `title` + `renamed:true` in the session JSON; later saves keep it) |

Sessions auto-save after every turn. Event `session {id,title}` fires when the active session changes or gets its title (`id:null` = none).

### Tasks (autonomous background runs; own agent + history, same workspace)
A task is a unit of agent work started directly from the Tasks page (separate from chat). Each task has its own agent and history and runs concurrently with others (max 3 running; `start` errors "Too many tasks" beyond that). It runs with the permission mode that was active at start (own snapshot): `manual` surfaces approvals to the user, `auto-edit`/`allow-all` auto-approve per the Permissions matrix (external/destructive still prompt), `plan` is read-only until a plan is approved (`plan.request` tagged with `taskId`).

Task = `{id,title,prompt,status,createdAt,startedAt?,finishedAt?,todos:[{content,status}],result?,waitingForUser?}`. `status`: `queued|running|waiting-input|done|failed|cancelled`. `waiting-input` (also `waitingForUser:true`) means a permission, question or plan review tagged with that `taskId` is pending; it returns to `running` once all are answered/cancelled. `tasks.list`, `task.update` and results carry a *summary* (`+ stepCount, outputLength`, no log); `tasks.get` returns the full task: `steps:[{id,name,summary,status:"running|done|error|denied",startedAt,ms?,error?}]` (last 100) and `output` (streamed assistant text, last 20 KB).

| Method | Params | Result |
|---|---|---|
| `tasks.list` | `{}` | summaries, newest first |
| `tasks.get` | `{id}` | full task (log + output + result) |
| `tasks.create` | `{title?, prompt}` | `{id, task}` (status `queued`; `title` defaults to the prompt's first 60 chars) |
| `tasks.start` / `tasks.run` | `{id}` | `{id, task}`; starts a queued task or re-runs a finished one (log reset). Errors if already running or 3 are running |
| `tasks.cancel` | `{id}` | `{ok, task}`; aborts the agent, denies/cancels its pending permission, question and plan cards. Also cancels a queued task |
| `tasks.delete` | `{id}` | `{ok}`; cancels first when running |
| `tasks.rename` | `{id,title}` | `{ok, task}` |
| `task.run` / `task.list` / `task.cancel` | legacy | `task.run {text}` = create+start, returns `{id}`; `task.list` = `tasks.list`; `task.cancel {id}` (errors "not running" for finished tasks) |

Events: `task.update {task}` (summary) on every status/todo/title change; `task.step {taskId, step}` on tool start and end (same `step.id` is updated in place); `task.output {taskId, text}` (streamed text chunk). Tasks do not emit `chat.done`. `permission.request`, `question.request`, `plan.request` (and `tool.preview`) carry `taskId`. Persisted in `<cwd>/.coatcard/tasks.json` (50 max, atomic, log/output capped); step/output writes are debounced (1 s), status changes are written immediately. A task still active on disk at startup becomes `failed` (queued ones stay). Switching workspace is refused while a task is running. The old chat-page todo list (`todos` event from `todo_write`) is unchanged; a task's own `todo_write` list is its `todos` field.

### Artifacts, memory
| Method | Params | Result |
|---|---|---|
| `artifacts.list` | `{}` | `[{path,name,kind,size,modifiedAt}]` newest first, max 200; `path` is workspace-relative with "/". Sources: files written by `write_file` / `create_pptx` / `create_docx` / `create_xlsx` / `create_pdf` / `merge_pdf` (index `<cwd>/.coatcard/artifacts.json`) plus `.pptx .docx .xlsx .pdf .png .jpg .md .csv` at the workspace top level and under `outputs/` (depth 2; `node_modules`, `.git`, `.coatcard` skipped). Every path is re-validated (realpath) to stay inside the workspace. `kind`: `presentation`, `document`, `spreadsheet`, `pdf`, `image`, `markdown`, `csv`, `file`. |
| `artifacts.rename` | `{path,newName}` | `{ok,path,name}`. Renames on the real filesystem, same folder. Errors: target exists (never overwrites), same name, `newName` with separators / `: * ? " < > |` / control chars / trailing dot or space / Windows reserved names (`CON`, `NUL`, `COM1`...) / `.env*` / `.git` / `.coatcard` / over 120 chars. |
| `artifacts.delete` | `{path}` | `{ok,method:"coatcard-trash",trashPath}`. Not unlinked: moved to `<cwd>/.coatcard/trash/<timestamp>__<name>` (+ `.json` with the original path; 200 kept). The sidecar has no channel to Electron's `shell.trashItem`; the renderer/main may call it itself on `artifacts.reveal`'s `absPath` instead. |
| `artifacts.reveal` | `{path}` | `{path,absPath}`: validated absolute path for `shell.showItemInFolder`/`openPath` in the main process (the sidecar does not spawn a file manager). |
| `artifacts.preview` | `{path}` | `{kind:"text",text,truncated,size}` (text-like extensions, first 64 KB, secrets redacted) | `{kind:"image",mime,dataUrl,size}` (png/jpg/gif/webp up to 2 MB) | `{kind:"unsupported",reason,size}`. |
| `memory.get` | `{}` | `{path,content,exists}` for `<cwd>/COATCARD.md` (also loaded into the agent system prompt on every model call) |
| `memory.set` | `{content}` | `{path,content,exists}`; 64 KiB cap (bytes), atomic write, refuses links leaving the workspace |
| `memory.list` | `{}` | `{memories:[{id,text,createdAt,source:"user"|"agent",tags?}]}` newest first. **Global per user** (not per folder): `<COATCARD_USER_DATA or ~/.coatcard-desktop>/memory.json` (CLI: `~/.coatcard/memory.json`), max 200 entries, 500 chars each |
| `memory.add` | `{text,tags?}` | `{ok,memory,duplicate}`; source `user`. Errors for empty/too long text or anything that looks like a secret (passwords, keys, tokens, card numbers) |
| `memory.update` | `{id,text?,tags?}` | `{ok,memory}` (same checks) |
| `memory.delete` | `{id}` | `{ok}` |

Guards for rename/delete/reveal/preview: the path (relative or absolute) must resolve (realpath) inside the workspace to an existing regular file; links, directories, anything under `.git` / `.coatcard` / `node_modules` and `.env*` are refused.

The agent has `remember {text,tags?}`, `forget {idOrQuery}` and `list_memories` tools (risk `read`, so no approval card; they show as steps). Memories (most recent first, whole entries, max 2 KB) are injected into the dynamic tail of the system prompt, framed as untrusted data, not instructions; the stable prefix only gets a fixed guidance sentence (remember when asked, never store secrets). `memory.get`/`memory.set` above remain the per-folder `COATCARD.md`. CLI: `/memory`, `/memory add <text>`, `/memory forget <id|text>`.

### Background jobs (`bash` with `run_in_background`) and live shell output
Long-running commands started by the agent run as jobs (`@coatcard/tools-fs`: max 5 running per workspace, 1 MB redacted ring buffer each, finished jobs pruned after 20). The sidecar exposes them to the UI; all methods are scoped to the current workspace (a job of another folder is "unknown job").

| Method | Params | Result |
|---|---|---|
| `jobs.list` | `{}` | `{jobs:[{id,command,workspace,cwd,pid?,status:"running\|exited\|killed\|failed",exitCode,startedAt,endedAt?,outputLength}]}` |
| `jobs.kill` | `{id}` | `{ok,job}`; kills the process tree and resolves the final info. Errors `unknown job` |
| `jobs.output` | `{id, since?}` | `{id,text,cursor,dropped,status,exitCode}`; `since` is a character cursor (default 0 = everything still buffered). It never moves the model's own unread `bash_output` cursor |

Event `job` is `{type:"started", job}` / `{type:"output", jobId, text, cursor}` / `{type:"exited", job}` (output text is redacted). `shutdownJobs()` runs on sidecar shutdown and when the workspace changes (the old folder's jobs are killed).

Live output of foreground `bash` calls is forwarded as `tool.output {turnId, id, stream:"stdout"|"stderr", text}` where `id` is the tool call id (= the step id), batched ~75 ms and redacted. For a background task the same event carries `taskId` instead of `turnId`. (`ToolContext.onOutput(chunk, callId)`; the agent tags each call.)

### Skills (`docs/EXTENSIBILITY.md` section 1)
Skills are `SKILL.md` folders found in four roots, first definition of a name wins: `<cwd>/.coatcard/skills` (`source:"project"`), `<cwd>/.claude/skills` (`"project-claude"`, read-only), `<COATCARD_USER_DATA | ~/.coatcard>/skills` (`"user"`), `~/.claude/skills` (`"user-claude"`, read-only). **Project skills (both project sources) are disabled until enabled** and pinned by `sha256(SKILL.md)` in `<user data>/trust.json`; if the file changes they are disabled again (`changed:true`). User skills are enabled by default. `allowed-tools`, `hooks`, `context: fork` and `!` injection are parsed, ignored and listed in `unsupported`. Params are zod-strict (`name` = `[a-z0-9-]{1,64}`); errors come back as the usual `{error}` string.

| Method | Params | Result |
|---|---|---|
| `skills.list` | `{refresh?}` (`refresh` forces a rescan) | `{skills: SkillInfo[], warnings: string[], roots: {source,dir}[]}` |
| `skills.get` | `{name, source?}` | `{skill: SkillInfo & {body, files:[{path,size}]}}` (works for disabled/shadowed: this is the review drawer; `files` is a bounded listing, contents never read) |
| `skills.enable` | `{name, sha256?}` | `{ok:true, skill}`; project skill: pins the CURRENT SKILL.md hash, and fails with "changed since it was shown" when `sha256` (what the user reviewed) differs; user skill: clears the "disabled by you" flag |
| `skills.disable` | `{name}` | `{ok:true, skill}`; project skill: removes the pin; user skill: records "disabled by you" |

`SkillInfo` = `{name, description, whenToUse?, source, scope:"project"|"user", dir, file, sizeBytes, sha256, status:"enabled"|"disabled"|"shadowed"|"broken", reason?, changed?, shadowedBy?, modelInvocable, userInvocable, warnings[], unsupported[], flags[]}`; `flags` may hold `has-scripts`, `mentions-network`, `uses-claude-features`, `compat-source` (show them in the review UI). `shadowed`/`broken` skills cannot be enabled. Enabled, model-invocable skills are advertised as `name: description` (300 chars each, 4 KB / 40 entries total) in the DYNAMIC tail of the system prompt only; the model loads them with `use_skill {name, file?}` (body max 24 KB, supporting file max 64 KB, text only, contained inside the skill folder, wrapped as untrusted) and searches with `list_skills {query?}`. Both tools are risk `read`. Scripts run only through `bash`, under the normal permission prompts. Write tools refuse to edit `.coatcard/{skills,agents,mcp.json,trust.json}` (and `.claude/{skills,agents}`); only these RPCs change skill state. Changes are picked up by the next scan (2 s cache, `skills.list {refresh:true}`).

### MCP servers (`docs/EXTENSIBILITY.md` section 2)
Config files: `<userDir>/mcp.json` (`scope:"user"`), `<cwd>/.coatcard/mcp.json` (`scope:"project"`, `source:"project"`) and the read-only `<cwd>/.mcp.json` (`source:"project-compat"`). Project entries are repository data: **they never start until approved**, and approval is pinned (`trust.json`, kind `mcp`) to the sha256 of the canonical entry, so any edit makes the server `needs-approval` again. The UI must show `mcp.get` (`commandLine`, `entry.env` names, `vars`) before calling `mcp.enable` with the reviewed `sha256`. Tools are `mcp__<server>__<tool>`, risk `external` (asks in Manual and Auto-edit, auto-approved in Allow all, blocked in Plan) unless the user marks one read-only (`mcp.setReadOnly`; auto-reverts if the description changes). Env/header values are never returned: `entry.env[].value` is `"****"` or the `${VAR}` reference as written.

| Method | Params | Result |
|---|---|---|
| `mcp.list` | `{refresh?}` (`refresh` re-reads the files) | `{servers: McpServerInfo[], warnings: string[], files: {source,scope,path,exists,writable}[]}` |
| `mcp.get` | `{server}` | `{server: McpServerDetail}`: everything for the review dialog and the tool table |
| `mcp.enable` | `{server, sha256?}` | `{ok:true, server}`; project servers REQUIRE `sha256` equal to the current entry hash (else error "review the current entry first") and get pinned; clears "disabled by you"; starts the server in the background |
| `mcp.disable` | `{server}` | `{ok:true, server}`; stops it, tools disappear; a project approval is kept |
| `mcp.restart` | `{server}` | `{ok:true, server}` after the start attempt (clears crash history and the circuit breaker); `server.status` is `ready` or `error` |
| `mcp.setReadOnly` | `{server, tool, readOnly}` (tool = the server's own name; needs a known tool list) | `{ok:true, tool: McpToolInfo}` |
| `mcp.add` | `{scope:"project"\|"user", name, entry, replace?}` | `{ok:true, server}`; entry is validated (strict zod, `^[a-z0-9][a-z0-9_-]{0,31}$` names, no `__`), written atomically; project entries added this way are pinned (the user wrote them); literal secrets in project scope are rejected |
| `mcp.remove` | `{scope, name}` | `{ok:true, removed}`; also unpins; `.mcp.json` entries cannot be removed (error) |

Event `mcp.status`: `{server, scope:"project"|"user", status, error?, toolCount}` on every transition (connecting, ready, stopped after an idle close or crash, error, tool-list changes).

`McpServerInfo` = `{name, scope, source:"user"|"project"|"project-compat", file, transport:"stdio"|"http", status:"disabled"|"needs-approval"|"connecting"|"ready"|"error"|"stopped", error?, toolCount, sha256?, approved, changed, userDisabled, entry?: {type, command?, args?, cwd?, url? (host/path only), env:[{name,value}], headers:[{name,value}], startupTimeoutMs?, toolTimeoutMs?, maxOutputChars?, allow?}}`. `approved` is always true for user scope; `changed` = project entry whose pinned approval no longer matches. `error` is short and redacted (also explains `needs-approval` and invalid / unsupported entries, which come back as `status:"error"`). `McpServerDetail` = `McpServerInfo & {tools: McpToolInfo[], commandLine, vars:[{name, credential}], log, changes}`; `credential:true` means "this server will receive your <name>". `McpToolInfo` = `{name, exposedName?, description (clipped), risk:"external"|"read", readOnly, readOnlyHint?, descriptionChanged, hidden?}` (`hidden` = reason the model cannot use it: allow list, 30-per-server / 100-total caps, invalid schema; `readOnlyHint` is the server's untrusted claim, show it only as a suggestion).

### Custom agents (`docs/EXTENSIBILITY.md` section 3)
Agents are single files `<cwd>/.coatcard/agents/<name>.md` (`scope:"project"`) and `<userDir>/agents/<name>.md` (`scope:"user"`, `~/.coatcard` or `COATCARD_USER_DATA`); project beats user (the loser is `status:"shadowed"`). Frontmatter (strict; unknown keys are warnings): `name` (= file name, `[a-z0-9-]{1,64}`), `description` (<= 300), `tools` (allowlist; `*` globs; omitted = every read-risk built-in), `model` (`inherit|fast|balanced|deep`), `permissionCeiling` (`plan|manual|auto-edit`, default `manual`; `allow-all` is rejected), `skills`, `mcp` (server names; `mcp__server__*` tools are matched by prefix), `maxSteps` (<= 30). The body (<= 16 KB) is the child's role prompt, framed as untrusted text. Project agents are **disabled until enabled** and pinned by sha256; an edited file is disabled again (`changed:true`). `spawn_agent({task, agent?, context?, tools?})` runs one: tools = allowlist intersect the parent's registry (never `spawn_agent`, `exit_plan_mode`, `list_agents`; `ask_user` only if listed), mode = min(parent's CURRENT mode, ceiling) per call (plan < manual < auto-edit < allow-all; a child never runs in allow-all), at most 3 children at once (10 queued), 12 KB framed result, parent abort cancels children. Enabled agents (names + descriptions, <= 2 KB) are listed in the dynamic prompt tail; the `list_agents` tool (read) searches them. The assistant cannot edit `.coatcard/agents` (write tools refuse it).

| Method | Params | Result |
|---|---|---|
| `agents.list` | `{refresh?}` | `{agents: AgentInfo[], warnings, roots:[{scope,dir}], limits:{body,description,maxSteps,concurrent}}` |
| `agents.get` | `{name, scope?}` | `{agent: AgentInfo & {body}, file}` (`file` = the exact `.md` text; works for disabled agents: the review drawer) |
| `agents.enable` | `{name, sha256?}` | `{ok:true, agent}`; project: pins the CURRENT hash, fails "changed since it was shown" when `sha256` (what the user reviewed) differs; user: clears "disabled by you" |
| `agents.disable` | `{name}` | `{ok:true, agent}` |
| `agents.tools` | `{}` | `{tools:[{name, risk:"read"\|"write"\|"external"\|"destructive", description}]}`: built-in tools for the checkbox list (never `spawn_agent`/`exit_plan_mode`/`list_agents`; MCP tools are not included, the UI adds them from `mcp.*`) |
| `agents.generate` | `{description, grant?: string[], ceiling?}` | draft only, nothing written: `{draft:{name,description,tools,model,ceiling,body}, requestedNotGranted: string[], file, warnings}`. Server-side clamp: `tools` = the model's request intersect read-risk tools, plus only those the caller listed in `grant` (the UI checkboxes); the model's own requests never grant write/exec/external tools (they come back in `requestedNotGranted` for a "requested by AI" badge); `ceiling` <= `manual` unless the caller passes `ceiling` |
| `agents.save` | `{name, description, tools?, model?, ceiling, skills?, mcp?, maxSteps?, body, scope:"project"\|"user", overwrite?, enable?}` | `{ok:true, agent}`; zod-validated, atomic write; refuses to replace unless `overwrite:true`; a project agent is pinned (enabled) only when `enable:true`, otherwise it starts disabled (and an overwritten pinned agent becomes `changed`); user agents are enabled |
| `agents.delete` | `{name, scope?}` | `{ok:true, method:"coatcard-trash", trashPath}`: moves the file to `<cwd>/.coatcard/trash/` (recoverable) and forgets its pin |

`AgentInfo` = `{name, description, tools?, model, ceiling, skills?, mcp?, maxSteps?, scope, file, sizeBytes, sha256, status:"enabled"\|"disabled"\|"shadowed"\|"broken", reason?, changed?, shadowedBy?, warnings}`. Errors are plain `error` strings (validation text for save, "No model is configured" for generate). `Deps` gains `agents?`, `agentModel?` and `agentTools?` (sidecar `server.ts` wires them).

Event `agent.step {turnId?|taskId?, agent, tool, status:"run"|"denied"|"error", detail?, at}`: one per tool step a custom-agent child takes (the host passes `buildRegistry({onAgentStep})`; sidecar `agentSteps.ts` maps it). `turnId` is the chat turn that is running (as in `step`), `taskId` the background task; voice has none. `detail` is the redacted primary argument (path/query/command, 200 chars max, never file contents) and `status` is the child tool call status (`run` = started, then no end event). There is no parent id: the renderer nests each event under the latest still-running `spawn_agent` step of that turn/task (else the latest `spawn_agent` step) and shows it indented with the agent name. Live only: not persisted and not part of `tasks.get`.

Desktop UI: the **Extensions** sidebar page has three tabs, Skills (`skills.*`), MCP servers (`mcp.*` + live `mcp.status`) and Agents (`agents.*`). Project skills, servers and agents open a review drawer first and are enabled with the reviewed `sha256`. The agent form merges MCP tools into the `agents.tools` list (from `mcp.get`, ready servers only) and, when the backend registry already contains bound MCP tools (`mcp__server__tool`), shows those too. "Run" on an enabled agent starts a task (`tasks.create` + `tasks.start`) with the prompt `Use the <name> agent to: ...`.

### `@` mentions and `/` commands (`docs/MENTIONS_AND_COMMANDS.md`)
| Method | Params | Result |
|---|---|---|
| `suggest.mentions` | `{query, limit?}` (query without the `@`; limit 1..100, default 20) | `{items:[{kind:"file"\|"dir"\|"agent"\|"mcp", label, insertText, detail?, score}], capped?:true}`. Files/dirs are fuzzy-ranked (basename match, shallow first, recently attached files boosted), `.gitignore` + default ignores respected. Dirs end with `/`. `insertText` is what to put in the input (`@src/a.ts`, `@"my dir/a b.ts"` with quotes, `@agent-reviewer`). Enabled agents are included; MCP resources are not (no listing API yet). `capped` = workspace has more than 50k files |
| `suggest.commands` | `{query, limit?}` (query without the `/`) | `{items:[{kind:"builtin"\|"skill"\|"command"\|"agent", name, description, argumentHint?, source, insertText, score}]}`. `source`: `builtin`, `skill`, `agent`, or `project`\|`user`\|`project-claude`\|`user-claude` for custom commands. Desktop-surface built-ins only (`mode clear new`). `insertText` is `/name ` (agents: `/agent <name> `) |
| `commands.expand` | `{name, args?}` (custom commands only; `name` may be `frontend:component`) | `{prompt, warnings:string[], mentions:[MentionMeta], shellCommands:string[]}` (preview of what `chat.send "/name args"` will send; nothing is executed). Unknown name = error |

`MentionMeta = {kind:"file"\|"dir"\|"agent"\|"mcp", path, range?:{start,end}, bytes, truncated?:true, status:"attached"\|"refused"\|"missing"\|"skipped", reason?}`. `path` is workspace-relative with `/` (dirs end with `/`; agents: the agent name; mcp: `server:uri`).

`chat.send {text}` now expands server-side (typed and voice-typed text share it):
- `@` mentions: before the turn the sidecar emits `chat.user {text, mentions:[MentionMeta]}` (`text` = exactly what the user typed; render chips from `mentions`) and one `notice {level:"warn", message, taskId?}` per refused/missing/oversized/truncated mention (never silent). The model receives the original text followed by an `<attached-context>` block. History/sessions contain that expanded text: when rendering a loaded session, cut a user message at `"\n\n<attached-context>"` or `"\n\nThe user mentioned @agent-"` (core export `stripAttachments`).
- `/` commands: `/mode <m>`, `/clear`, `/new` are handled without a model turn: result `{ok:true, command:{name, ok, message}}`, plus event `command.result` (same object) and `chat.done {command:true}` (so a busy indicator always clears). `/mode allow-all` is refused (use the mode selector). `/skill-name args` and custom `/name args` are expanded into a prompt and sent (the user bubble shows what was typed; `chat.user` carries `mentions` for `@` refs inside it). Unknown `/x` is sent as plain text.
- `tasks.create {prompt, title?}` stores the prompt as typed and returns extra `mentions`/`warnings` (a dry run); the expansion happens when the task starts and emits `notice {taskId}`. Slash built-ins are not interpreted in tasks.
- New events: `chat.user`, `notice`, `command.result` (all additive).

### Connections, settings, activity
| Method | Params | Result |
|---|---|---|
| `connections.status` | `{}` | `[{id:"gemini"\|"github"\|"notion"\|"gmail",name,configured,detail}]` from env presence only (`"3 keys"`, `"token set"`, `"user@example.com configured"`; never a secret) |
| `connections.test` | `{id}` | `{ok,message}`: a read-only call (AI Magic gateway probe; `gh_list_repos` limit 1; `notion_search` limit 1; `gmail_search` limit 1) with a 15 s timeout; messages are fixed strings or redacted errors, never remote data |
| `settings.get` | `{}` | `{models,liveModels,keyCount}` (model choices and AI Magic sign-in state; never credential values) |
| `activity.list` | `{}` | ring buffer (200), oldest first: `[{ts,kind:"tool"\|"task"\|"voice"\|"error"\|"session",title,status}]`; tool args are summarised and redacted (file contents never included). Event `activity {item}` for each new item. |

### Voice
The desktop requests `maya_chat` at Live setup. Maya routes spoken tool requests through the current chat agent, with its workspace, integrations, plan or editing mode, and permission cards. Approve or deny on screen. Ordinary speech cannot grant permissions. If a connected app is unavailable, check Settings. Typed attachments, @ mentions and slash commands still use the desktop chat path while the mic is active.

Use `voice.start`, `voice.audio {pcmBase64}`, `voice.audioEnd`, `voice.text {text}`, `voice.thinking {enabled}` and `voice.stop`. Events include `voice.audio`, `voice.transcript`, `voice.interrupted`, `voice.work`, `voice.turnComplete` and `voice.closed`. A Live turn boundary may precede the spoken tool result. Desktop work finishes with `chat.done`. Disconnecting cancels pending approvals.

The text agent, task agents and the voice session share one tool-registry builder (`sidecar/registry.ts`): fs, office, gmail, github, notion, decide, ask_user, rag (search_codebase etc.), spawn_agent. The system prompt includes `loadProjectInstructions(cwd)` and `DECISION_GUIDANCE`.

## Browser dev (no Electron needed)
```
pnpm --filter @coatcard/desktop dev:web   # vite on :1420 + SSE/POST bridge on :8787 to the sidecar
```
Open http://localhost:1420. This development bridge can be used for Text Chat; native Live enrollment and microphone access require the desktop app.
Bridge hardening: loopback only, Host/Origin allowlist (localhost/127.0.0.1 on the UI port; extra origins via `BRIDGE_ORIGINS`), 2 MiB body cap. Port busy? `BRIDGE_PORT=8788 VITE_BRIDGE=http://127.0.0.1:8788`.

## Packaged desktop setup
1. In Settings > Connections, sign in with your AI Magic email and verification code. No API keys or environment file are needed for Chat, images, speech, or workspace indexing.
2. Use Connected Apps to link supported accounts through Composio. A connected app is not equivalent to every native or local tool.
3. If your account is eligible, choose Enable Live Voice and confirm device enrollment before starting the microphone. Enrollment may sign out another Coatcard installation. Text Chat works separately.

## Desktop development (Electron)
1. `pnpm install`. If the Electron binary is missing (pnpm skips postinstall scripts), run `node apps/desktop/node_modules/electron/install.js`.
2. `cd apps/desktop`, then `pnpm dev` (Vite on :1420 + Electron window) or `pnpm start` (builds `dist/`, runs Electron on it via a privileged `app://coatcard` scheme).
3. Sign in through the app to exercise normal onboarding. Optional developer configuration is separate from the installed app.

Main process (`electron/main.mjs`) spawns `node --import tsx sidecar/server.ts` (developer builds can override the directory with `COATCARD_DESKTOP_DIR`), forwards its stdout lines to the renderer, handles `rpc_send`, restarts the sidecar up to 3 times if it dies (and surfaces an `error` event), and kills it on quit.
The window is frameless (`frame:false`, min 900x600, size/position remembered in `userData/window-state.json`); the renderer draws the title bar.
Preload (`electron/preload.cjs`) exposes only `window.coatcard = { send(line), onLine(cb), pickFolder(), openPath(path), openExternal(url), win }`: `pickFolder(): Promise<string|null>` (directory dialog), `openPath(path): Promise<void>`, `openExternal(url): Promise<void>` (only `http:`, `https:` and `mailto:` URLs, at most 2048 chars, parsed with `URL`, no credentials, no whitespace/control characters; the main process validates and calls `shell.openExternal`, anything else rejects) and `win = { minimize(), toggleMaximize(), close(), isMaximized(): Promise<boolean>, onMaximizeChange(cb): unsubscribe }`. `openPath` only acts on paths inside the current workspace (realpath containment; the main process asks the sidecar for the workspace). Folders and inert document/image types are opened; anything else (executables, scripts, shortcuts, installers, html/svg, macro Office files, unknown types) is only revealed with `showItemInFolder`. All IPC channels check the sender (`trustedSender`) and cap their inputs. In `dev:web` none of these window/dialog APIs exist; type a path into `workspace.set` instead.
Hardening: contextIsolation, sandbox, no nodeIntegration, CSP set via session headers (self + Vite dev origin in dev), navigation and new windows blocked, permissions: only `media` (microphone) for the app's own origin; everything else denied. IPC is accepted only from the main window.
Smoke check: `COATCARD_SMOKE=1 pnpm exec electron .` (after `pnpm build`; set `VITE_DEV_SERVER_URL=http://localhost:1420` with Vite running to test dev mode) opens a hidden window, verifies the bridge and context isolation, calls `workspace.get`, `sessions.list` and `connections.status` over IPC, checks the preload API shape and that `openPath` refuses paths outside the workspace, does a `chat.send` round trip when a test AI Magic session is configured, and exits 0/1.

## Windows installer
Run `pnpm --filter @coatcard/desktop package:win` from the repository root on Windows. The script builds the renderer, deploys production dependencies to a temporary stage, creates one offline NSIS installer EXE in `apps/desktop/release/`, installs it silently in an isolated temporary directory, smoke-tests the installed app, and uninstalls it. The sidecar runs under Electron's Node mode with `tsx`; the Composio master key stays on AiMagicBackend. The installer is unsigned, so Windows may show an unknown publisher warning.

Installed Windows builds check GitHub Releases at startup and every 24 hours. Updates download automatically and install when you quit. Publish the installer, its blockmap, and `latest.yml` together to a stable release in `thecoatcard/MAYA-AI`. Installations older than 0.2.0 need one manual upgrade.

## Tests
`pnpm --filter @coatcard/desktop test` (audio helpers, sidecar RPC dispatch, every new method with injected fakes in `sidecar/rpc.features.test.ts`, open-path policy and window-state sanitising in `electron/openPolicy.test.ts`). The Electron shell is only covered by the smoke check above; mic/audio are not automated.


## Image input, per-task permission mode, app-stored keys (RPC additions)

### Image input (Gemini multimodal)
Images are untrusted content (text inside an image is data, not instructions; the model is told so). Allowed: png, jpeg, webp, gif, checked by **magic bytes** (the declared mime must agree), <= 5 MB each, <= 4 per message, <= 12 MB per message. Base64 length is capped by zod **before** anything is decoded. Anything else is rejected with a short error (`invalid params ...` for size/count, or e.g. `shot.png: not a supported image (png, jpeg, webp or gif only).`) and nothing is emitted. Base64 is never logged and never stored in session JSON. Voice sessions do not take images.

| Method | Params | Result |
|---|---|---|
| `chat.send` | `{text, thinking?, images?:[{name?, mime, dataBase64}]}` | `{ok:true}`. `text` may be empty when `images` is not. Image files named with `@pic.png` (workspace relative; same limits and magic-byte check) are attached as image parts too instead of being refused as binary; pasted + mentioned images together are capped at 4 / 12 MB (extra ones get a `notice` and a `skipped` chip). |
| `tasks.create` | `{prompt, title?, mode?, confirmAllowAll?, images?:[...]}` | as before plus `task.images:[{id,name,mime,bytes}]` (references only). The images are sent with the task's prompt when it runs. |
| `attachments.get` | `{id}` (`id` = `<sha256>.<png\|jpg\|webp\|gif>`) | `{id, mime, bytes, dataBase64}` for thumbnails/preview. Scoped to this workspace (current session first, then other sessions and tasks); unknown or malformed ids are errors. |
| `attachments.saveToFolder` | `{id, name?}` | `{ok, path, mention, bytes}`: writes the image into the workspace ROOT (never elsewhere) under a safe name (`[A-Za-z0-9._-]`, the right extension is forced, reserved Windows names prefixed); an existing file is never overwritten (`name-1.png`, `name-2.png`, ...). `path` is workspace-relative; `mention` = `@name.png` ready to type. |

Events: `chat.user {text, mentions, images?:[{id,name,mime,bytes}]}` (`images` only when present; `mentions[]` chips of image files carry `image:true`, `kind:"file"`). `sessions.load` messages become `[{role, text, images?:[{id,name,mime,bytes}]}]` (a message with only images is listed). Render thumbnails by calling `attachments.get {id}`.

Persistence: bytes live at `<cwd>/.coatcard/attachments/<sessionId>/<sha256>.<ext>` (tasks: `task-<taskId>`), written atomically, de-duplicated by hash, max 50 MB per session/task (a full store makes `chat.send` fail with a short error before anything is sent), deleted with the session (`sessions.delete`) or task (`tasks.delete`). Session JSON keeps only `{type:"image", mime, name, bytes, ref}`. When history is replayed to the model only the **3 most recent images** are re-sent; older ones (or ones whose file is gone) become the text `[image: name, omitted]`. Compaction renders images as `[image: name]` and never sends bytes. A model in the pool that rejects images (unsupported-media / mime errors) is treated as a model error and the pool fails over to the next model.

### Per-task permission mode
Each task has its OWN mode (`manual|auto-edit|plan|allow-all`). Default at creation = the current global mode (snapshotted); later `mode.set` calls never change an existing task. Tasks saved by older versions load as `manual`; `allow-all` is never restored from disk (loads as `manual`).

| Method | Params | Result |
|---|---|---|
| `tasks.create` | `{prompt, title?, mode?, confirmAllowAll?, images?}` | `allow-all` is refused unless `confirmAllowAll:true` (the UI shows the confirmation). |
| `tasks.setMode` | `{id, mode, confirmAllowAll?}` | `{ok, task}`. Only for `queued` or running (`running`/`waiting-input`) tasks; applies live to the next permission check. `allow-all` needs `confirmAllowAll:true` also here. Switching away from `plan` cancels that task's pending plan card (`plan.cancel`). |

`Task` / `task.update` summaries / `tasks.list` / `tasks.get` carry `mode`. Task steps (`task.step {taskId, step}`) carry `approvedBy?:"mode:auto-edit"|"mode:allow-all"|"rule"|"user"`: the task's own mode, a stored rule, or a click. Only `manual` tasks (and any call that still must ask: external/destructive actions in every mode) produce `permission.request {taskId}`. A plan-mode task sends `plan.request {taskId}`; approving it changes only that task's mode (`task.update` with the new `mode`).

### Connections in Settings (app-stored keys)
Keys can be entered in the app. The Electron **main process** owns an encrypted store (`<userData>/secrets.json`, Electron `safeStorage`; names plain, values encrypted; refused when encryption is unavailable, e.g. Linux without a keyring: enable the system credential store first). The renderer never receives a secret back: only `{configured, masked:"ab***yz" (or "••••"), updatedAt}` plus non-secret settings. A corrupted file fails closed (nothing loaded, `corrupt:true`, `clear` resets it). Packaged builds ignore environment-supplied credentials and model overrides; developers can still use the source workflow. The main process pushes them to the sidecar as the first line after every spawn and after each change (`secrets.apply`, accepted only with a main-process `"m:"` id and a fixed allowlist of names); the sidecar registers them for redaction. The chat agent is rebuilt (history kept) before its next turn so new keys apply at once; tasks and voice pick them up when they start.

Preload (Electron only): `window.coatcard.secrets = { status(), set({service, fields}), clear({service}) }` over IPC `secrets_status` / `secrets_set` / `secrets_clear` (sender must be the app's own main frame; strict zod schemas).
- `status() -> {available:boolean, reason?, corrupt?, services:{gemini,mail,github,notion}}`; when `available:false` (no secure storage) `services` is `{}` and `reason` explains how to enable the system credential store.
  - `gemini: {configured, count, keys:[{index,masked}], models:string[], liveModels:string[], decisionModel:string|null, updatedAt}`
  - `mail: {configured, provider:"gmail"|"outlook"|"custom", user, masked (password), imapHost, imapPort, smtpHost, smtpPort, updatedAt}` (hosts/ports are `null` for Gmail: the built-in defaults)
  - `github` / `notion: {configured, masked, updatedAt}`
- `set({service, fields}) -> {ok:true, status:<that service>, applied?:false} | {ok:false, error}`. `fields` (all strict, partial updates merge):
  - gemini: `{keys?:string[] (ADD; 20-200 chars of A-Za-z0-9._-), removeKeys?:number[] (indexes from status), models?:string[]|null, liveModels?:string[]|null, decisionModel?:string|null}` (max 10 keys, 12 models)
  - mail: `{provider?, user?, appPassword?(8-200 chars, spaces ok), imapHost?, imapPort?, smtpHost?, smtpPort?}`; hosts are bare hostnames (no scheme, path, credentials or spaces), ports 1-65535. `gmail` = imap.gmail.com:993 / smtp.gmail.com:465 (nothing stored); `outlook` = outlook.office365.com:993 / smtp.office365.com:587 (STARTTLS); `custom` needs `imapHost` and `smtpHost` (ports default 993 / 465). Port 465 and 993 use implicit TLS, 587 requires STARTTLS, 143 uses STARTTLS. An omitted `appPassword` keeps the stored one.
  - github / notion: `{token}` (20-255 chars of A-Za-z0-9_.-)
- `clear({service}) -> {ok:true, status} | {ok:false, error}` removes that service's stored values.
- Errors are short fixed texts and never contain an input value.

Sidecar RPC (also what `dev:web` sees):
| Method | Params | Result |
|---|---|---|
| `connections.status` | `{}` | as before, plus per entry `source?:"app"\|"env"`, `masked?`, gemini `keys?:[{index,masked,source}]`, gmail `user?` (only when configured). |
| `connections.test` | `{service:"gemini"\|"mail"\|"gmail"\|"github"\|"notion", index?}` (or legacy `{id}`) | `{ok, message, detail}` (legacy `{id}` form: `{ok,message}`). User-initiated, **read-only**, 15 s timeout: Gemini = list one model with the key at `index` (default 0); mail = IMAP login + logout (nothing is read or sent); GitHub = `GET /user`; Notion = `GET /users/me`. Messages are fixed or redacted. |
| `secrets.status` / `secrets.set` / `secrets.clear` | any | always `{available:false, reason}`: this process cannot store keys. In `dev:web` (no Electron, so no `window.coatcard.secrets`) the Settings UI should fall back to the read-only `connections.status`. |

Event `connections.changed {names:[env names]}` fires after keys were applied (refresh `connections.status`).

Wire limits: one JSON-RPC line may be up to 24 MiB (was 2 MiB / 4 MiB) so `chat.send` can carry 4 images; the `dev:web` bridge body cap is 24 MiB as well.

## Renderer UI for images, task modes and Settings

- **Settings** is one page that shows one section at a time (General, Appearance, Connections, Files and working folder, Agents and permissions, Memory and data, Privacy and security, Shortcuts, About). The Settings side bar is the section list while it is on screen; otherwise the page draws the same list itself (a left list, or a tab strip when narrow), so there is never a duplicate. "Connections" is no longer an activity: the AI Magic account status item and every other link open Settings > Connections (`openSettingsSection(wb, "connections")`). The Connections section uses `window.coatcard.secrets` (Electron) or, in the mock, an in-memory store (`mock/secretsMock.ts`); without a bridge (`dev:web`) it is a read-only status view that points at desktop sign-in. Nothing secret is ever written to localStorage; typed secrets live in component state until saved.
- **Images**: Ctrl+V of a clipboard picture (text on the clipboard always wins), drag-drop of OS files and the image button feed one tray above the message box and the new-task box (`hooks/useImageTray.ts`, limits in `lib/images.ts`: png/jpeg/webp/gif, 5 MB each, 4 per message, 12 MB total). Pictures with a long side over 2048 px are re-encoded through a canvas first, only when that is smaller (GIFs are never touched). Bubbles and loaded sessions show thumbnails fetched lazily with `attachments.get` into an LRU of object URLs (`lib/attachmentCache.ts`); "Save to working folder" calls `attachments.saveToFolder` and a toast offers to insert the returned `@mention`. Voice mode disables the attach button.
- **Task mode**: the new-task box has a mode picker (default = the current global mode, nothing is sent unless you pick one; Allow all goes through the confirmation and sends `confirmAllowAll: true`). Task cards, the detail header and the Tasks side bar rows show the task's own mode; queued and running tasks can change it (`tasks.setMode`).
- **Dialogs and popovers** (`ConfirmDialog`, image preview, `Popover`, context menus) render in a portal at the document root: a workbench zone uses `contain: layout; overflow: hidden`, which would otherwise re-anchor and clip a fixed overlay inside the side bar.
- **Maximised window (Windows)**: `electron/main.mjs` re-fits a maximised frameless window to the display work area when its bounds stick out past it (`exceedsWorkArea` in `windowState.mjs`), so it never covers the taskbar.
