# `@` mentions and `/` commands

Backend + CLI for Claude-Code-style `@` mentions and `/` commands. Code: `packages/tools-fs/src/{mentions,suggest,commands}.ts`
(exported from `@coatcard/tools-fs`), sidecar RPC `apps/desktop/sidecar/mentions.ts`, CLI menu `apps/cli/src/complete.ts`.

## Claude Code behavior vs Coatcard

Sources: code.claude.com docs (slash commands / skills pages, fetched while building this) plus known interactive behavior.
Items marked "not re-verified" come from prior knowledge of Claude Code, not from a page fetched today.

| Topic | Claude Code | Coatcard |
|---|---|---|
| `@file` | Fuzzy path completion; file content is added to the turn as context (not re-verified) | Same. Content goes into an `<attached-context>` block after the user's unchanged text, flagged as untrusted data |
| `@dir/` | Lists the directory (not re-verified) | Same: non-recursive listing, dirs first, skips `node_modules`/`.git`/`dist`..., 200 entries max |
| Respects .gitignore | Yes (not re-verified) | Yes, plus default ignores; index capped at 50k files |
| Line ranges `@file#L10-20` | Supported (not re-verified) | Supported (`#L10`, `#L10-20`, `#L10-L20`) |
| Paths with spaces | Quoted `@"a b.ts"` (not re-verified) | `@"a b.ts"` (the menu inserts the quotes itself) |
| `@agent-name` | Forces a subagent | `@agent-name` or bare `@name` when it is an enabled agent: adds an instruction to delegate through `spawn_agent`. Disabled/unknown agent: visible warning, nothing delegated |
| `@server:resource` (MCP) | Attaches an MCP resource | Parsed and routed through an optional `ctx.mcp.read`; `@coatcard/mcp` has no resource API yet, so today it yields a visible "not available" warning and the menu lists none. **Gap** |
| Size caps | Not documented | 100 KB/file, 300 KB/message, 20 mentions/message, binary refused, secrets files refused (`.env*` except `.env.example`, `*.pem`, `*.key`, `id_*`, `.npmrc`, ...), content passed through `redactSecrets`, workspace containment via `resolveInside` (symlink/junction escapes refused) |
| Emails / code / escapes | `user@example.com` is text | Same; `@` inside backtick spans and fences is literal; `\@` escapes; trailing punctuation is not part of the path |
| Custom commands | `.claude/commands/**/*.md` (merged into skills; still work), subfolder = `/a:b` namespace | `.coatcard/commands/**/*.md` (project) and `<user data dir>/commands` (user). Subfolder namespacing `/frontend:component`. Max depth 4, 300 files, 32 KB each, symlinks not followed |
| Frontmatter | `description`, `argument-hint`, `allowed-tools`, `model`, `disable-model-invocation`, `arguments`, ... | `description` (falls back to first body line) and `argument-hint` are used. Every other key is parsed and **ignored with a warning** |
| Arguments | `$ARGUMENTS`, `$ARGUMENTS[N]` (0-based), `$N` (0-based in current docs), shell-style quoting, `\$` escape, appends `ARGUMENTS: ...` when unused, values not re-expanded | `$ARGUMENTS`, `$ARGUMENTS[N]` (0-based), `$1`..`$9` **1-based** (the classic form; deliberate, matches the request and older commands), quoting, `\$`, `ARGUMENTS:` fallback, single pass |
| `!` bash in commands | `` !`cmd` `` and ```` ```! ```` blocks run before the model sees the prompt, gated by `allowed-tools` | **Never run during expansion.** The marker stays visible (`[shell command to run: ...]`), the prompt tells the model to run it with the normal permission-gated `bash` tool, and `shellCommands` is returned for hosts. Reason: expansion must not become an execution path for text that came from a repo |
| `@file` inside commands | Works | Works, through the same expander (also for `@` in the arguments) |
| Name clashes | Built-ins reserved; skill beats command; personal beats project | Built-in wins; skill beats custom command; user dir beats project dir |
| `.claude` folders | Native | **Off by default.** `.claude/commands` and `~/.claude/commands` are read only when `COATCARD_CLAUDE_SKILLS=on` (same switch as skills). Reason: a cloned repo must not silently change what the assistant sees; Coatcard's native location is `.coatcard/` |
| Skills as commands | `/skill-name` | Same for enabled, user-invocable skills (CLI and desktop). Skill text is untrusted: `@` inside it is never expanded |
| Built-ins | `/help /compact /clear ...` | Real Coatcard set: `/help /clear (/new) /mode /undo /checkpoints /project /memory /skills /skill /mcp /agents /agent /todos /sessions /resume /exit`. No `/compact` (compaction is automatic) |

## Safety model

- Mentions and commands only ever add *text* to the user's message. They cannot widen tools or permissions, never auto-run anything.
- Project command files are untrusted text but need no pinning: they only produce a prompt the user explicitly typed `/name` for.
- `.coatcard/commands` (project and user dir) and `.claude/commands` are protected from model writes by `guardConfigDirs`.
- There is no "read before edit" precondition in `edit_file` today, so attached files are not tracked for it. Attached files do feed the
  suggestion recency index (`noteRecentFile`) and an optional `onRead(abs, rel)` hook exists for a future precondition.
- Expanded text is what the model sees and what is saved in the session; `stripAttachments(text)` returns what the user typed (cuts at `\n\n<attached-context>` / the agent instruction). Session titles use it.

## Desktop slash handling (chat.send)

Handled in chat: `/mode <manual|auto-edit|plan>` (allow-all refused: needs the UI confirmation), `/clear` and `/new` (new session; refused while a turn runs),
`/undo` (never restores by itself: returns `action:"confirm-undo"` with the checkpoint; the UI confirms, then calls `checkpoint.restore`).
`/skill-name args` and custom `/name args` become prompts. Anything else, including unknown `/x`, goes to the model as plain text. Other built-ins are CLI-only.
