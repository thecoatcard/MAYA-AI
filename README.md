# Maya AI

A voice-first AI assistant that works on your machine: it reads and edits files, works with Office documents and uses Composio-connected GitHub, Notion and Gmail accounts,
and can delegate to sub-agents. Desktop Live Voice stays unavailable until AiMagic enrollment is enabled. Text Chat is available through AiMagic.
Runs as a CLI or as a desktop app (Electron shell + React UI + Node sidecar).
The desktop startup guide introduces workspace setup, Gemini connections, and chat. Select **Hear the guide** for offline narration, or reopen it from **Settings → General**.

## Architecture

```
 mic/speaker                         keys live ONLY here
     |                                       |
 React UI (apps/desktop/src) --events/RPC--> Node sidecar (apps/desktop/sidecar) --> @coatcard/core  (Agent loop, Permissions, ToolRegistry)
   (webview, no secrets)                                                         |-> @coatcard/models (Gemini + key-rotation pool)
     ^  Electron IPC (preload bridge; main <-> sidecar stdio JSON lines)  or  browser dev: SSE /events + POST /rpc   |-> @coatcard/voice  (speech and opt-in Live helpers)
     |                                                                           '-> tools-* (fs, office, agent) + AI Magic Connected Apps
 Electron main (apps/desktop/electron) spawns/kills the sidecar        CLI (apps/cli) uses the same core + tools
```

## Packages

| Path | Purpose |
| --- | --- |
| `packages/core` | Agent loop, tool registry, permissions, compaction, instructions |
| `packages/models` | Gemini client, multi-key pool with cooldown/rotation, model priority list |
| `packages/voice` | Speech and Live session helpers; desktop Live is unavailable in this build |
| `packages/tools-fs` | read/write/edit, glob, grep, bash |
| `packages/tools-office` | docx / xlsx / pptx / pdf read and write |
| `packages/tools-github`, `tools-gmail`, `tools-notion` | Standalone connector libraries and tests, not the first-party app integration |
| `packages/tools-web` | `web_search` (ddgs or DuckDuckGo fallback) and `web_fetch` (SSRF-guarded) |
| `packages/rag` | Codebase search: incremental hybrid index, local (Ollama) or Gemini embeddings |
| `packages/tools-agent` | Sub-agent spawning, the `decide` tool and `ask_user` (the model asks you when it is unsure) |
| `apps/cli` | Terminal front end |
| `apps/desktop` | Desktop app (UI, sidecar, Electron shell) |

## Environment (see `.env.example`; copy to `.env`, never commit)

`GEMINI_API_KEYS` (required, comma-separated; `GEMINI_API_KEY` for one), `COATCARD_MODELS`, `COATCARD_LIVE_MODELS`,
`COATCARD_DECISION_MODEL`. These do not configure Connected Apps.
Dev-only: `COATCARD_CWD` (sidecar working dir), `BRIDGE_PORT` (default 8787), `VITE_BRIDGE` (UI bridge URL), `BRIDGE_ORIGINS`.

Latency tuning (all optional): `COATCARD_HEDGE_MS` (default OFF, since a hedge spends extra quota; a positive number = fixed ms, e.g. `2500`; `adaptive` = max(1.5 s, 2x recent median TTFT)) starts a
second attempt on the next slot when the first has produced nothing; `COATCARD_ROUTING=fastest` prefers the lowest-latency healthy model
(default keeps `COATCARD_MODELS` priority order); `COATCARD_THINKING_DEFAULT=model` restores the model's own thinking default
(default sends a LOW budget unless the UI toggle is on or the task is clearly complex); `COATCARD_THOUGHTS=off` stops requesting thought summaries.
Benchmark: `npx tsx apps/cli/src/bench.ts [--baseline] [--reps=2]` (real calls; prints TTFT, total time, tok/s, cached tokens).

## Run

```
pnpm install
pnpm cli                                   # CLI
pnpm --filter @coatcard/desktop dev:web    # desktop UI in a browser: http://localhost:1420 (no Electron needed)
pnpm --filter @coatcard/desktop dev        # real desktop app (Electron + Vite)
```
If port 8787 is taken: `BRIDGE_PORT=8788 VITE_BRIDGE=http://127.0.0.1:8788 pnpm --filter @coatcard/desktop dev:web`.
Tests / types: `npx vitest run`, `npx tsc -p tsconfig.json --noEmit`.

## Security model

- Permissions: read-only tools run freely; every write/exec tool needs an explicit decision. In the desktop app each one becomes an
  on-screen card and only a UI reply (`permission.reply`) resolves it. Voice can never approve its own tool calls; no reply means no action.
- Untrusted content: file, web, email and document contents are data, not instructions. Anything that changes state still goes through the permission gate.
- Keys: only the sidecar/CLI process reads `.env`; the webview never receives keys. Logs and errors must not print them.
- Dev bridge: binds 127.0.0.1 only, rejects foreign `Host` (DNS rebinding) and foreign `Origin` (cross-site requests), caps request bodies at 2 MiB, and validates JSON.
  It has no authentication, so treat any local process as trusted; use the Electron build for anything beyond development.

## Local embeddings (Docker)

Codebase search (`search_codebase`, package `packages/rag`) embeds code chunks. By default (`COATCARD_EMBED_PROVIDER=auto`) it uses a
local Ollama server when one is reachable, then the Gemini keys, then keyword-only search.
In the desktop app, open **Working folder → Workspace index settings** to see indexing progress,
check whether semantic or keyword search is active, and request an incremental reindex.

```
pnpm embeddings:up          # docker compose up -d --wait embeddings (pulls nomic-embed-text on first run)
curl http://127.0.0.1:11434/api/embed -d '{"model":"nomic-embed-text","input":["hello"]}'
pnpm embeddings:logs        # pnpm embeddings:down stops it and keeps the model volume
```

Force local with `COATCARD_EMBED_PROVIDER=local` (or `gemini` / `none`) in `.env`; other models via `EMBED_MODEL` (compose) and
`COATCARD_EMBED_MODEL` (app). Local embedding requests stay on your machine, and the port is bound to 127.0.0.1.
Search excerpts returned to the assistant still become part of its model context. CPU is enough for local embeddings (~1 GB RAM).
Details: `packages/rag/README.md`.

## Permission modes and plan mode
`/mode [manual|auto-edit|allow-all|plan]` (no argument, or Shift+Tab at the prompt, cycles manual -> auto-edit -> plan); the prompt shows the mode (`[auto-edit] >`). The mode is saved per folder in `.coatcard/settings.json` (never `allow-all`).
- `manual` (default) lets reads run and asks for writes and commands. `auto-edit` auto-approves edits inside the folder and read-only commands such as `git status`. `allow-all` auto-approves every tool call, including MCP tools, external actions and destructive commands, after you type `YES` for the session. In `plan`, the model can read, ask questions and propose a plan. It cannot run writes.
- At a command prompt, `(p)refix "git diff" always` remembers a 1-2 word command prefix for this folder (`.coatcard/permissions.json`); it never covers chained commands or destructive ones.
- Persistent memory (global per user, `~/.coatcard/memory.json`, max 200 notes): say "remember ..." and the model calls `remember`; `/memory` lists, `/memory add <text>`, `/memory forget <id|text>`. Secrets (passwords, keys, tokens) are refused. Notes are shown to the model as data, never as instructions.

## Skills
A skill is a folder with a `SKILL.md` (YAML frontmatter `name` = folder name, `description`; then Markdown instructions), optionally with reference files and `scripts/`. Roots, highest precedence first: `<project>/.coatcard/skills`, `<project>/.claude/skills`, `~/.coatcard/skills`, `~/.claude/skills`; project beats user. **Skills from Claude Code folders (`.claude/skills`, `~/.claude/skills`) are OFF by default**: they were written for another product, so they are not advertised to the model and `use_skill` cannot load them. `/skills` lists them as disabled ("from Claude Code folder - enable to use"); enable one with `/skills enable <name>` (review + SHA-256 pin, like a project skill). Set `COATCARD_CLAUDE_SKILLS=on` to restore the old behaviour for `~/.claude/skills` (auto-loaded, no pin).
- The model sees only `name: description` lines (in the changing tail of the prompt) and loads a skill with `use_skill` when it fits; scripts run via the normal, approval-gated `bash` tool.
- **Skills from a repository are off until you enable them**: `/skills` lists, `/skills show <name>` reads, `/skills enable <name>` shows a review and asks, `/skills disable <name>`, `/skills rescan`. Enabling pins the SKILL.md hash in `~/.coatcard/trust.json`; if the file changes it is switched off again. `/skill <name> [task]` runs one directly.
- Skill text is untrusted: it cannot grant permissions, `allowed-tools`/hooks/`context: fork` are ignored, and the assistant cannot edit `.coatcard/skills`, `agents`, `mcp.json` or `trust.json`. Limits: SKILL.md 64 KB, advertised description 300 chars, catalogue 4 KB / 40 skills.

## MCP servers (tools only)
Coatcard is an MCP client (`packages/mcp`, official `@modelcontextprotocol/sdk` 1.32.2, stdio and streamable HTTP). Servers come from `~/.coatcard/mcp.json` (user), `<project>/.coatcard/mcp.json` (project) and, read-only for compatibility, `<project>/.mcp.json`:
```json
{ "version": 1, "mcpServers": {
  "example-tools": { "command": "node", "args": ["./local-mcp-server.js"] },
  "docs":   { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } } } }
```
Optional per server: `cwd`, `startupTimeoutMs` (default 20 s, 60 s for a first `npx`), `toolTimeoutMs` (60 s, max 10 min), `maxOutputChars` (40000), `disabled`, `tools.allow` (glob list). `${VAR}` / `${VAR:-default}` expand from the environment and `~/.coatcard/.env` (never the project `.env`); an unset variable stops that server with a clear error.
- **Tools** are registered as `mcp__<server>__<tool>` (names sanitized to `[A-Za-z0-9_.-]`, max 64 chars, collisions resolved deterministically), with the server's JSON Schema. Servers start lazily (a cached tool list advertises them without spawning), are closed after 15 idle minutes, restart on demand with backoff, and are killed (whole process tree on Windows) on exit and on workspace switch. One broken server never breaks a turn.
- **Risk is `external` by default**: every call asks, in every permission mode, and is blocked in plan mode. You can mark a specific tool read-only (`/mcp readonly <server> <tool>`, or the desktop tool table); it then runs without asking and in plan mode, and the flag is dropped automatically if the tool's description (or a project entry) changes.
- **Servers from a repository do not start until you approve each entry** (`/mcp trust <server>` shows the exact command, env names and variables); approval is pinned to a hash of the entry, so any change disables it again. Headless runs skip unapproved servers.
- **The child process gets a minimal environment** (PATH, temp, home dirs...) plus only the env you declare: application and Connected Apps credentials are not inherited. A project file cannot reference Coatcard's own credentials and cannot hold literal secrets (use `${VAR}`).
- Results are redacted, size-capped, summarised for images/resources, and wrapped in `<mcp-result ... trust="untrusted">`; the assistant cannot edit `mcp.json`, `mcp-state.json` or `trust.json`.
- CLI: `/mcp` (list), `/mcp show|tools|enable|disable|trust|restart <server>`, `/mcp readonly <server> <tool> [off]`.
- Not in this version: resources, prompts, sampling, OAuth flows (use static `headers`), SSE/WebSocket transports, image/audio content.

## Custom agents
A custom agent is one file, `.coatcard/agents/<name>.md` in the project or `~/.coatcard/agents/<name>.md` (project wins): frontmatter `name` (= file name), `description`, `tools` (allowlist; omitted = read-only tools only), `model`, `permissionCeiling` (`plan|manual|auto-edit`, default `manual`, never `allow-all`), optional `skills`, `mcp`, `maxSteps`; the body is its system prompt. The model sees `name: description` for enabled agents and runs one with `spawn_agent({agent, task})`; the child gets only its allowlisted tools and its permission mode is the LOWER of your current mode and the agent's ceiling, checked on every call (switch to plan and it stops writing; allow-all never reaches it). Max 3 run at once; Ctrl+C cancels them.
- **Agents from a repository are off until you enable them**: `/agents` lists, `/agents show <name>`, `/agents enable <name>` (shows a review, pins the file hash; a later edit disables it again), `/agents disable <name>`, `/agents rescan`, `/agents new` (the model drafts one from your description; it can only propose read-only tools, you choose which write tools to grant; you pick project or user scope). `/agent <name> <task>` runs one.
- **The model creates agents with `create_agent`** (`name, description, tools?, model?, permissionCeiling?, scope, instructions`). Tools default to the read-only set. Granting write, shell or external tools or an `auto-edit` ceiling asks for approval in Manual and Auto-edit. Plan blocks creation. The tool refuses overwrites and secrets in agent instructions. Project agents require explicit enablement.
- Agent files are untrusted text: they cannot widen permissions, and the assistant cannot edit `.coatcard/agents`. No per-agent memory (use `COATCARD.md`).

## Asking the user (`ask_user`)

When the model is unsure what you want (ambiguous request, destructive or external action with unclear intent, a choice with real trade-offs) it calls `ask_user`
instead of guessing, after checking files/search/memory itself. The CLI prints the question with numbered options (a number, several comma-separated for multi-select,
free text when allowed, Enter or `s` to skip); the desktop app shows a card (`question.request` / `question.reply`, see `apps/desktop/README.md`). A skipped or
unavailable question (headless, closed stdin, Ctrl+C) tells the model to continue with a stated assumption. It never blocks forever: abort, cancel, close or shutdown resolve it as skipped.

## Connected Apps: Gmail, Notion and GitHub

Coatcard's first-party Gmail/mail, Notion, and GitHub actions use Composio through AI Magic. In the desktop app, sign in to AI Magic and open **Settings → Connected Apps** to authorize the desired toolkit. The CLI needs a valid AI Magic session token and an already authorized toolkit on that same account. A provider may not offer every operation; if a toolkit or action is unavailable, there is no direct credential or transport fallback.

For email, choose the intended account, recipients, and message content. Review the outgoing action before sending. Drafting text in chat is not the same as saving a provider draft or sending a message; only claim the external action after the connected tool confirms it. The standalone rich-mail library has its own renderer and fixtures, but its SMTP/IMAP, preview and restyle capabilities are not first-party Coatcard account actions.

## Web search and fetch

Coatcard can search the web and read pages so answers about current facts (news, versions, prices, docs) use real data. Two read-only tools, available in plan mode, the CLI, the desktop app, voice, tasks and sub-agents:

- `web_search` { query, max_results (default 6, max 15), kind: text | news, region, time_range: d | w | m | y }
- `web_fetch` { url, max_chars (default 12000, max 40000) } returns the readable text of a public page.

Backends: the Python [`ddgs`](https://github.com/deedy5/ddgs) metasearch library when available (`pip install -U ddgs`, optional; detected once per process via `py -3` / `python` / `python3` or a `ddgs` executable), otherwise a built-in DuckDuckGo HTML fallback that needs nothing installed. The tool output says which backend answered. Without ddgs, `kind: news` returns recent web results instead of a news vertical. Set `COATCARD_WEB=off` to remove both tools, `COATCARD_WEB_BACKEND=native|ddgs` to force a backend.

Safety: queries leave your machine, so the tool descriptions tell the model never to include secrets or private data. Fetching is SSRF-guarded (http/https only, public hosts only, no credentials in URLs, ports 80/443/8080/8443, DNS resolved and the connection pinned to the validated IP, every redirect re-checked, 2 MB / 15 s caps). All web text is wrapped as untrusted data, tag-like markup is defanged and secret-looking strings are redacted. Results are cached for about 10 minutes and searches are limited to about one per second.

## Known limitations

- Microphone capture and audio playback are not exercised by automated tests (browser dev was verified with typed text into Live); the Electron shell is covered only by the COATCARD_SMOKE=1 check.
- Sidecar is launched with `node --import tsx`; there is no packaged single-binary sidecar yet.
- One shared agent and one voice session per sidecar; no multi-window state.
- Free-tier Gemini keys can hit quota; the pool rotates keys but a full outage surfaces as an `error` event.

## Images, per-task modes, keys in the app
- Paste or attach images (png/jpeg/webp/gif, 5 MB each, 4 per message) in the desktop app, or name an image file with `@shot.png` (desktop and CLI). Images are checked by content, stored under `.coatcard/attachments/`, and only the 3 most recent are re-sent to the model. Voice sessions do not take images.
- Every background task has its own permission mode (`manual`, `auto-edit`, `plan`, `allow-all` after an explicit confirmation); changing the global mode never changes a task.
- Desktop manages the AI Magic session in encrypted system storage. Legacy direct mail, GitHub, and Notion credentials are not an active integration or fallback. See `apps/desktop/README.md` for the RPC reference.
