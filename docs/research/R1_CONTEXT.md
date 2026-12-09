# R1: Context management for agentic work

## 1. Summary

- Coatcard already has a substantial context foundation: pre-call compaction, bounded tool output, persistent sessions, memory, RAG, tool isolation, and cache-stable prompt ordering. (Fact)
- The main weakness is that compaction is a lossy replacement of old history and its threshold is an approximate character-count estimate. It does not preserve a structured task state, model limit, or evidence ledger. (Fact)
- Context differs by execution mode: chat/task agents use the same loop, custom subagents start fresh with a capped handoff, while voice reconnect summarizes only a bounded transcript. These are useful boundaries, but there is no shared task-state handoff contract. (Fact)
- The clearest high-value improvement is a compact, structured continuation record for compaction and session resume, backed by tests that check goals, decisions, open work, files, and verification survive. (Assumption: likely higher value than adjusting the fixed threshold alone.)
- Keep retrieval and cache optimizations incremental. RAG already supports just-in-time retrieval, and system prompts/tool specs are intentionally stable at the front; do not introduce explicit provider caches until cost, model compatibility, and invalidation are demonstrated. (Fact + recommendation)

## 2. Method and sources

- Read `CLAUDE.md`, then inspected agent loop and compaction, session persistence, prompt construction, project instructions and memory, ask-user flow, subagent spawning, sidecar session/question handling, RAG, MCP result framing, Gemini model failover, and Live voice reconnect code.
- Used repository source as the evidence for Coatcard behavior. File and line references below are relative to repository root.
- Compared against public primary documentation from Anthropic, OpenAI, and Google. No proprietary prompts or source code were copied.
- REA tools are present in this session, but I did not inspect local installed products with them. No claims below rely on REA. Product comparison is limited to public documentation.

## 3. Findings

| Finding | Fact or Assumption | Evidence | Impact | Effort |
|---|---|---|---|---|
| Compaction runs before each model call when estimated history plus system/tool overhead exceeds 80,000 tokens. It defaults to retaining four recent turns. Estimate is chars divided by four, with images assigned an approximate fixed cost. | Fact | `packages/core/src/compaction.ts:3-21,58-62`; `packages/core/src/agent.ts:161-168` | Simple control, but model-specific limits and non-text payload accounting are not exact. | S |
| Compaction summarizes older messages into one text note. It renders tool results to at most 2,000 characters each, limits rendered input to 300,000 characters, and on summarizer failure retains only shortened historical user requests. Recent skill outputs are specially retained, up to three at 5,000 chars each. | Fact | `packages/core/src/compaction.ts:26-41,53-56,63-99` | Failure fallback loses decisions, findings, action state, and tool evidence beyond old user asks. Even a successful summary has no required schema or fidelity check. | M |
| Tool outputs above 12,000 characters are truncated head/tail in history; repeating the exact same call gets a larger view. MCP outputs are redacted, framed as untrusted, and capped; RAG results are framed as untrusted and capped at 12,000 chars. | Fact | `packages/core/src/agent.ts:288-295`; `packages/mcp/src/result.ts:41-52`; `packages/rag/src/tools.ts:28-31,121-125` | Output budgets are protective. A repeated call's exact-argument key is per-agent and does not apply to every tool's own internal output cap. | S |
| The stable system prompt contains shared behavior, while workspace path and dynamic content come later for implicit prefix reuse. Project instructions load only `COATCARD.md`, falling back to `AGENT.md`, from the current root. Memory is untrusted framed data and capped at 2,048 bytes by default. | Fact | `packages/core/src/prompt.ts:42-57`; `packages/core/src/instructions.ts:4-18`; `packages/core/src/memory.ts:19,160-183` | Prompt caching has deliberate ordering. Only one root instruction file is loaded, unlike hierarchical instruction discovery some coding tools document. | S |
| User questions are bounded and designed to batch ambiguities; the desktop broker caps pending asks at five and expires them after 24 hours. Answers are inserted as tool results in the conversation. | Fact | `packages/tools-agent/src/ask.ts:13-34,36-69`; `apps/desktop/sidecar/questions.ts:8-16,39-78` | Good interruption model. Long-lived suspended tasks rely on runtime state; persistence across app restart was not established. | S |
| Generic and custom subagents are fresh Agents. Custom task handoff includes optional context capped to 8,000 chars; generic handoff includes context and task, child does not receive spawn_agent, and results are explicitly framed untrusted. | Fact | `packages/tools-agent/src/spawn.ts:80-85,89-160`; `packages/core/src/agents.ts:481-485` | Isolation limits context bleed and recursive growth, but users/parent must choose what to pass. No automatic shared progress/evidence artifact is visible in this implementation. | S |
| RAG search is just-in-time, hybrid keyword/vector, session-aware (demotes already seen ranges), and asks the agent to open authoritative files for verification. Indexing may return partial results after a 12-second default wait. | Fact | `packages/rag/src/tools.ts:9-20,69-80,95-125`; `packages/rag/src/search.ts:23-57,64-85` | Appropriate alternative to placing whole-repository context in every prompt. Search state is separate from session transcript. | S |
| Sessions persist full repaired conversation history to `.coatcard/sessions`, exclude provider-native raw payloads, and restore portable history. | Fact | `packages/core/src/session.ts:27-30,51-55,70-108`; `apps/desktop/sidecar/sessions.ts:7-23` | Resume preserves transcript but not an explicit compact task-state record or provider cache. | S |
| Gemini failover strips provider-native raw payloads when switching models, and adapter rebuilds portable messages with a documented thought-signature bypass for old calls. | Fact | `packages/models/src/pool.ts:302-304`; `packages/models/src/gemini.ts:13-31` | Failover preserves conversation content as much as possible but changes representation and may lose provider-specific reasoning metadata. Compaction also drops old raw data from request messages. | S |
| Voice stores up to 20 transcript turns of 2,000 chars each; fallback reconnect context clips each turn to 500 chars. Same-model reconnect may use a provider resume handle instead of that summary. | Fact | `packages/voice/src/session.ts:30-34,80-90,109-123` | Predictable bounded continuity; it does not carry structured commitments or tool outcomes. | S |
| Prompt caching should follow stable-prefix ordering; explicit Gemini caching has model-specific support and operational/cost constraints, while implicit caching depends on reusable leading content. | Fact from docs | `packages/core/src/prompt.ts:42-57`; [Gemini implicit caching guidance](https://developers.googleblog.com/en/gemini-2-5-models-now-support-implicit-caching/); [Gemini caching guide](https://ai.google.dev/gemini-api/docs/caching) | Preserve the current ordering. Explicit cache lifecycle could increase complexity and stale-context risk. | M |
| Claude Code documents hierarchical `CLAUDE.md` memory, and OpenAI's Codex prompting guide describes compaction as supporting long trajectories. Antigravity docs describe subagents with independent context and task artifacts such as plans/walkthroughs. | Fact from public docs | [Claude Code memory](https://docs.anthropic.com/en/docs/claude-code/memory); [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide); [Antigravity subagents](https://antigravity.google/docs/subagents); [Antigravity feature overview](https://antigravity.google/docs/features) | These support keeping delegated context scoped and making task progress reviewable. They do not prove exact internal runtime behavior. | S |
| Gemini guidance recommends keeping stable content first for cache reuse and placing task-specific instructions after long context; its API also offers explicit caching on supported models. | Fact from public docs | [Gemini implicit caching](https://developers.googleblog.com/en/gemini-2-5-models-now-support-implicit-caching/); [Gemini 3 long-context guidance](https://developers.googleblog.com/new-gemini-api-updates-for-gemini-3/); [Gemini caching guide](https://ai.google.dev/gemini-api/docs/caching) | Stable-prefix and focused task-tail principles align with current prompt layout. Verify model-specific API support before adding cache handles. | S |
| Exact current local behavior of Claude Code, Codex CLI, and Antigravity was not inspected; publicly available documentation is incomplete about internal context algorithms. | Fact | Method limitation; REA was available but not used. | Do not treat the comparison as a behavioral parity audit. | S |

## 4. Prioritised recommendations

1. **Persist a compact continuation record alongside conversation history.** (Assumption, highest value)
   - Keep it separate from user-visible transcript text, with fields for goal, accepted decisions, completed work, remaining work, important paths/evidence, and verification performed or pending.
   - Update it during compaction and before session save/resume. Restore it as a clearly delimited context note, preserving trust framing and existing transcript repair behavior.
   - Candidate ownership: `packages/core/src/compaction.ts` for record generation, `packages/core/src/session.ts` for additive persistence, `packages/core/src/agent.ts` for insertion. `apps/desktop/sidecar/sessions.ts` is the adapter.
   - Tests: deterministic fake summarizer returns structured state; summarizer failure still preserves tasks and decisions; saved/resumed state survives; no tool call/result pair is split; untrusted tool data cannot become instructions.
   - Risk: duplicated or stale state can conflict with the transcript. Keep the record small and treat the latest user messages as authoritative.

2. **Make compaction budget model-aware and observable before changing its default.** (Assumption)
   - `packages/core/src/compaction.ts` should accept a budget derived from the selected provider/model rather than treating 80k as universal. Expose estimated usage and trigger reason through existing diagnostics or usage events.
   - Add tests for system/tool overhead, images, large structured arguments, and boundary behavior. Compare estimated tokens with provider-reported input usage using existing usage fields.
   - Risk: vendor tokenizers and image accounting differ; model failover means the active limit may change mid-session. Keep estimate conservative and do not claim it is exact.

3. **Make long tool output recoverable by stable references, not only repeated calls.** (Assumption)
   - At the loop boundary in `packages/core/src/agent.ts`, preserve current head/tail safety but consider a result reference and focused retrieval path for outputs where the tool can provide one. Do not store arbitrary unbounded data in memory or disk by default.
   - RAG already provides a good pattern: excerpt, path/line, then read the exact file. For MCP and shell-like outputs, clearly state that output was clipped and guide narrower queries.
   - Tests: verify truncation notice, repeated same call, distinct args, and output cap interactions for MCP/RAG.
   - Risk: extra retrieval APIs add lifecycle and cleanup complexity. Only implement where real workflows show repeated context loss.

4. **Standardize subagent handoff as a concise evidence brief.** (Assumption)
   - In `packages/tools-agent/src/spawn.ts`, encourage task, constraints, relevant paths, known findings, and expected final format. Existing `context` size limit and child isolation are good foundations.
   - Keep parent history isolated. Return a brief with findings, evidence paths, unresolved questions, and actions taken; preserve untrusted framing in `packages/core/src/agents.ts`.
   - Tests: empty context, near-limit context, child result with malicious instructions, timeout/partial result, and useful file/line evidence.
   - Risk: more schema fields may burden simple delegations. A structured prompt contract can be introduced without making every field mandatory.

5. **Improve voice reconnect continuity using salient state, not more raw transcript.** (Assumption)
   - `packages/voice/src/session.ts` already bounds transcript storage. Consider carrying a short state synopsis of active request, confirmed choices, and unfinished action alongside recent turns when a provider resume handle is unavailable.
   - Test fallback to another model after a tool call, long alternating speech, and preservation of confirmed user choices. Keep the existing turn and character caps.
   - Risk: over-compression can alter conversational intent. Label summary as context and avoid presenting guesses as user decisions.

6. **Retain current cache-friendly prompt arrangement and measure it.** (Fact-based recommendation)
   - `packages/core/src/prompt.ts` already places stable instructions first and dynamic workspace/memory/task text later. Maintain byte stability for the common prefix.
   - Extend existing latency/usage tests to assert stable system prefix across turns and record provider `cachedTokens`; this usage mapping exists in `packages/models/src/gemini.ts:78-84`.
   - Do not add explicit Gemini cache objects until supported model coverage, cache invalidation, key/model ownership, and billing break-even are verified. Caches are provider/model-specific and can fail over.

7. **Keep ask-user flow, improve resumability only if suspended-task persistence is a requirement.** (Assumption)
   - `packages/tools-agent/src/ask.ts` already asks only for consequential ambiguity, batches missing information, and suggests a recommended option. `apps/desktop/sidecar/questions.ts` has bounded pending asks and cancellation.
   - If tasks must survive app restart, persist a safe task checkpoint before awaiting the question and reattach the answer on resume. Relevant owner is the task lifecycle in `apps/desktop/sidecar/tasks.ts` plus RPC question routing.
   - Tests: answer, skip, cancel, expiry, process restart, and ensuring no external action happens before the needed answer.
   - Risk: persistence can retain sensitive prompts or stale pending approvals. Store minimal task state and never revive approval as if still granted.

## 5. What you could not verify

- I did not inspect locally installed Claude Code, Codex CLI, or Antigravity artifacts or live runtime behavior. Public docs support only the broad comparison noted above.
- I did not establish whether desktop task/question state survives a process restart; the inspected files show a bounded in-memory question broker, while task and session persistence paths are distinct.
- I did not benchmark actual prompt token counts or cache hit rates. The repository uses approximate character-based budget estimation and reports provider usage when available.
- I did not verify support, pricing, or minimum cacheable context for every configured Gemini model. Those details vary by model and can change.
- No tests or runtime executions were performed. This was research only.
