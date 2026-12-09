# R2: Agent behavior gap analysis

Research date: 2026-11-21

## 1. Summary

- **Fact:** Coatcard has streaming, cancellation, bounded parallel reads, approvals, plan mode, checkpoints, compaction, sessions, tasks, skills, MCP, subagents, and Gemini model/key fallback. Evidence: `packages/core/src/agent.ts:98-126,153-251`, `packages/core/src/permissions.ts:93-207`, `packages/core/src/session.ts:51-107`, `packages/models/src/pool.ts:192-405`.
- **Fact:** The clearest security gap is secret file access. `read_file` reads workspace files and applies pattern redaction, but does not deny `.env` or private-key paths. Custom secrets can reach model context. Evidence: `packages/tools-fs/src/index.ts:61-87`, `packages/core/src/redact.ts:3-18`.
- **Fact:** Checkpoint errors are silent and do not block writes. Evidence: `packages/core/src/agent.ts:363-369`, `packages/core/src/checkpoints.ts:62-75`.
- **Fact:** External and destructive actions still ask in allow-all, but shell commands execute as host child processes, not in an OS sandbox. Evidence: `packages/core/src/permissions.ts:146-162`, `packages/tools-fs/src/shell.ts:240-250,347-350`.
- **Assumption:** Best next investments are secret-path policy, visible checkpoint completeness, OS shell isolation, and clear child-agent authority. Desktop behavior is unknown because `apps/desktop/**` was excluded by instruction.

## 2. Method and sources

- Read `CLAUDE.md` first. Inspected non-desktop source for the agent loop, permission/mode logic, checkpoints, compaction, sessions, skills/trust, subagents, shell/filesystem, MCP, model pool, voice, error handling, and tests.
- Did not open or print secret values; excluded `.env*` from file discovery. Did not read or modify `apps/desktop/**`. No tests/build were run.
- Competitor facts are from official docs, not hidden internals:
  - Codex harness: https://developers.openai.com/blog/codex-as-a-platform
  - Codex architecture/security: https://developers.openai.com/api/docs/guides/agents-api/architecture and https://developers.openai.com/api/docs/guides/agents-api/environments/security
  - Claude settings/session recovery: https://code.claude.com/docs/en/settings and https://code.claude.com/docs/en/troubleshooting
  - Claude computer use: https://code.claude.com/docs/en/computer-use
  - Antigravity features/sandbox/settings: https://antigravity.google/docs/features, https://antigravity.google/docs/sandbox/, https://antigravity.google/docs/settings
- **Fact:** REA was available. Local command discovery found `codex.exe`, `claude.exe`, and `agy.exe`; those binaries were not analyzed. Product comparison uses public docs and repo source only.

### Side-by-side comparison

Each cell is marked Fact or Assumption. Competitor facts describe documented behavior, not implementation internals. Sources: linked official docs in Method and sources.

| Capability | Coatcard | Claude Code | Codex | Antigravity |
|---|---|---|---|---|
| Agent loop and streaming | Fact: local model/tool loop with stream callbacks, step bound, cancellation (`core/agent.ts:98-126,153-251`). | Fact: CLI/desktop supports interactive turns; docs describe session resume (`code.claude.com/docs/en/troubleshooting`). Internal loop details: Assumption. | Fact: official harness manages loop, streams execution, handles tools and session state (`developers.openai.com/blog/codex-as-a-platform`). | Fact: agent works across editor, terminal, browser; implementation details: Assumption (`antigravity.google/docs/features`). |
| Approval and isolation | Fact: risk-based modes, external/destructive always ask; shell host process, no sandbox established in inspected code (`core/permissions.ts:146-162`; `tools-fs/src/shell.ts:347-350`). | Fact: permission rules/modes; Bash is documented as sandboxed, computer-use runs on host after per-app approval (`code.claude.com/docs/en/settings`, `/computer-use`). | Fact: docs expose approval policies and configurable sandbox execution (`developers.openai.com/api/docs/guides/agents-api/environments/security`). Exact behavior in installed app: Assumption. | Fact: OS terminal sandbox, review policies, network controls documented (`antigravity.google/docs/sandbox/`, `/settings`). |
| Context and resume | Fact: history compaction and local persisted sessions; raw provider payloads are removed (`core/compaction.ts:58-100`; `core/session.ts:27,51-107`). | Fact: CLI `--resume`/session recovery is documented; internal persistence details: Assumption (`code.claude.com/docs/en/troubleshooting`). | Fact: official harness maintains session and supports continuation (`developers.openai.com/blog/codex-as-a-platform`). | Fact: app/CLI exposes task/artifact workflows; persistent transcript semantics not established by sources reviewed: Assumption. |
| Subagents | Fact: custom agents have allowlists and live mode ceiling; generic children share parent permissions (`tools-agent/src/spawn.ts:89-153`). | Fact: official docs describe configurable subagents; finer parity with Coatcard limits: Assumption (`code.claude.com/docs/en/sub-agents`). | Fact: official docs describe multi-agent orchestration and subagents (`developers.openai.com/api/docs/guides/agents-api/overview`). | Fact: feature docs show subagent cards and Agent Manager workflows (`antigravity.google/docs/features`). |
| Extensibility | Fact: skills, MCP, custom agents; MCP supports stdio/Streamable HTTP subset (`core/skills.ts`, `core/agents.ts`, `packages/mcp/src/config.ts:14-48`). | Fact: docs describe skills, MCP, plugins and hooks; exact runtime internals: Assumption. | Fact: harness supports MCP and application-owned tools/approvals (`developers.openai.com/api/docs/guides/agents-api/overview`). | Fact: docs list plugins, browser subagent and configurable policies (`antigravity.google/docs/features`). |
| Review and activity UX | Fact: core emits callbacks for tools, usage, todos, and child steps; desktop UX not assessed (`core/agent.ts:17-54`). Parity: Assumption. | Fact: docs describe permission cards and session change review; full CLI behavior varies by host. | Fact: app-server exposes events and approval requests; specific UI is outside this comparison (`developers.openai.com/blog/codex-as-a-platform`). | Fact: docs describe artifact review, Git-native Review pane, task artifacts (`antigravity.google/docs/features`). |
| Model fallback | Fact: key/model pool rotates, classifies failures, times out and hedges (`packages/models/src/pool.ts:192-405`). | Assumption: no equivalent fallback claim made from sources reviewed. | Assumption: no equivalent fallback claim made from sources reviewed. | Assumption: no equivalent fallback claim made from sources reviewed. |

## 3. Findings table

| Finding | Status | Evidence | Impact | Effort |
|---|---|---|---|---|
| Loop has step bounds, streaming, cancellation, parallel-safe read batches, output clipping. | Fact | `packages/core/src/agent.ts:98-126,153-251,266-296` | Strong baseline; limits runaway work/context. | S |
| Runtime schema validation, per-call risk, plan blocking, mandatory prompts for external/destructive calls. | Fact | `packages/core/src/agent.ts:328-352`; `packages/core/src/permissions.ts:120-162` | Good policy layer; not OS isolation. | S |
| File reads do not deny secret paths; pattern redaction cannot guarantee detection of custom secret values. | Fact | `packages/tools-fs/src/index.ts:61-87`; `packages/core/src/redact.ts:3-18` | Workspace credentials can enter model context. | S |
| Writes continue after checkpoint capture failure; checkpoint internals also swallow per-file failures. | Fact | `packages/core/src/agent.ts:363-369`; `packages/core/src/checkpoints.ts:62-75` | User may expect an undo point that does not exist. | S |
| Checkpoints are capped pre-change snapshots; secrets, `.coatcard`, and `.git` paths are skipped; restore consumes selected/newer checkpoints. | Fact | `packages/core/src/checkpoints.ts:6-18,78-108,189-233` | Useful recovery, not a transaction; skips should be visible. | M |
| Sessions save atomically, strip raw provider payloads, validate message shape, and repair unanswered calls on load. | Fact | `packages/core/src/session.ts:27,36-49,51-107` | Resume exists; raw provider state is not persisted. | M |
| Compaction summarizes older history, has a mechanical fallback, and retains recent skill results. | Fact | `packages/core/src/compaction.ts:34-41,53-100` | Good resilience; a durable tool activity audit log was not found in inspected core. | M |
| Custom agents have tool allowlists, live mode ceilings, depth one, result/concurrency/queue caps, and timeout handling. | Fact | `packages/core/src/agents.ts:16-40,75-101`; `packages/tools-agent/src/spawn.ts:29-51,89-127` | Bounded delegation. | M |
| Generic children reuse parent permissions. An allow-all parent can delegate a selected tool subset with those permissions. | Fact | `packages/tools-agent/src/spawn.ts:144-153`; `packages/core/src/permissions.ts:110-113` | Inherited authority should be visible. | S |
| MCP supports stdio and Streamable HTTP; validates config, caps servers/tools, trust-pins project entries, and has timeouts/restarts. SSE, WebSocket, OAuth-only, and SDK config forms are unsupported. | Fact | `packages/mcp/src/config.ts:14-48,101-108,131-148`; `packages/mcp/src/connection.ts:13-40` | Hardened subset with narrower transport/auth coverage. | M |
| MCP exposes read-only hints as suggestions and tracks read/external status. | Fact | `packages/mcp/src/manager.ts:17-33` | Conservative boundary; full host approval wiring was not reviewed. | M |
| Model pool classifies failures, rotates keys, deadlines attempts, and supports hedging/fallback. | Fact | `packages/models/src/pool.ts:16-47,108-148,192-205,275-405` | Reliable for supported Gemini providers. | M |
| Voice reconnects across slots and may resume with same-model handles; otherwise sends bounded transcript context. | Fact | `packages/voice/src/session.ts:80-129,146-150`; `packages/voice/src/transport.ts:54-67` | Useful continuity, separate from durable agent tool state. | M |
| Inspected packages/CLI tree has 66 test files. Coverage and pass status were not measured. | Fact | `rg --files packages apps/cli -g '*.test.ts'`; examples `packages/core/src/agent.test.ts`, `packages/mcp/src/manager.test.ts`, `packages/voice/src/session.test.ts` | Broad unit-test presence; integration status unknown. | M |
| Antigravity documents OS terminal sandboxing, network controls, review modes, and task artifacts. Coatcard shell path is host execution; desktop review parity unknown. | Fact / Assumption | https://antigravity.google/docs/sandbox/ and https://antigravity.google/docs/features; Coatcard shell evidence above. | OS isolation is a clear gap. | L |
| Codex docs describe harness protocol for threads, turns, events, approvals, sandbox policy, continuation. No equivalent was found in inspected core/CLI; desktop excluded. | Fact / Assumption | https://developers.openai.com/blog/codex-as-a-platform; `packages/core/src/session.ts:51-107`, `packages/core/src/agent.ts:17-54` | Host integration/recovery contract may be weaker. | L |
| Claude docs describe layered user/project/local/managed policy, live reload, permission rules, hooks, and resume. Coatcard has modes/rules/sessions, but no lifecycle hook system was found in inspected core. | Fact / Assumption | https://code.claude.com/docs/en/settings and https://code.claude.com/docs/en/troubleshooting; `packages/core/src/modes.ts:70-90`, `packages/core/src/session.ts:96-126` | Less enterprise policy and lifecycle automation. | M |

## 4. Prioritised recommendations

1. **Deny secret-bearing paths before reads.** Apply one policy to `read_file`, range reads, and content search. Deny `.env*`, private keys, credential files, and common local auth paths by default; allow explicit approval where needed. Keep value redaction as defense in depth. Start at `packages/tools-fs/src/index.ts:31-87` and `packages/tools-fs/src/safety.ts`.

2. **Expose checkpoint completeness.** Return captured/skipped/failed paths. For auto-approved writes, fail closed if required snapshots fail. For user-approved writes, show the failure and request approval to continue without undo. Start at `packages/core/src/checkpoints.ts:62-108`, `packages/core/src/types.ts:34-35`, and `packages/core/src/agent.ts:363-369`.

3. **Add OS-backed shell isolation.** Run ordinary commands with workspace-scoped writes, secret-path exclusions, and explicit network policy. Keep risk/approval logic; do not describe auto-edit/allow-all as sandboxing. Start at `packages/tools-fs/src/shell.ts:240-250,347-350`; Antigravity sandbox docs are a reference.

4. **Make child authority explicit.** Show child type, effective mode, allowlist, and inherited approvals. Decide whether generic children should get an explicit mode ceiling. Start at `packages/tools-agent/src/spawn.ts:89-115,130-153` and `packages/core/src/agents.ts:75-94`.

5. **Define a host session/event contract.** Document stable start, stream, cancel, resume, approval, and partial-outcome semantics. Consider bounded activity records for tool, risk, approval source, duration, checkpoint result, and child identity with redacted args. Audit desktop sidecar before deciding if missing. Start at `packages/core/src/agent.ts:17-54` and `packages/core/src/session.ts:51-107`.

6. **Add hooks only with a clear trust boundary.** If lifecycle automation is needed, start with typed callbacks around approval, tool execution, compaction, and resume. Arbitrary commands should be opt-in and sandboxed.

7. **Mark docs shipped/partial/planned.** Reconcile `docs/EXTENSIBILITY.md` and `docs/WORKBENCH_PLAN.md`. The extensibility doc labels itself a plan and records spawn assumptions; current custom-agent code has a live capped mode (`packages/tools-agent/src/spawn.ts:89-115`). Do not take roadmap text alone as proof of absence.

## 5. What could not be verified

- Desktop UI, sidecar protocol, event persistence, approvals, and voice integration. The brief prohibited touching `apps/desktop/**` because another run is editing it.
- Runtime correctness, tests passing, coverage, packaging, and platform shell behavior. No tests/build were run.
- Whether desktop already has artifact review, activity history, or a session protocol.
- Installed competitor internals. REA was available but artifacts were not analyzed; comparisons use official public docs.
- Product documentation varies by version, account, and OS.
