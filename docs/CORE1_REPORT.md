# Core hardening 1 report

## 1. Gate results

| Gate | Before | After |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | Not run | Pass, including after final edits |
| Focused Vitest for changed core and filesystem behavior | Not run | Pass, 4 files and 23 tests |
| `npx vitest run` | Not run | 137 files and 2,047 tests passed; 3 tests failed. One is the known background job timing test and passed when rerun alone. One desktop layout assertion failed again when rerun alone. The third failure was the old filesystem expectation that a secret path be readable; that test was updated and the focused filesystem suite passes. |
| Desktop TypeScript, Vite build, Electron smoke | Not run | Not run, desktop is outside this task's scope |

## 2. What changed

- `packages/tools-fs/src/safety.ts`, shared case insensitive sensitive-path classifier for secret file names and path components.
- `packages/tools-fs/src/index.ts`, `read_file` and explicit `grep` path reject sensitive paths; `glob` omits sensitive results.
- `packages/tools-fs/src/search.ts`, directory grep skips sensitive paths before opening files.
- `packages/tools-fs/src/sensitivePath.test.ts` and `packages/tools-fs/src/files.test.ts`, sensitive patterns, allowed lookalikes, resolved symlink denial, and updated read policy assertion.
- `packages/core/src/agent.ts`, `packages/core/src/checkpoints.ts`, `packages/core/src/types.ts`, checkpoint capture failures are reported by `onWarning` and appended to the result while the tool write still runs. Snapshot records partial failures and then reports them.
- `packages/core/src/compaction.ts`, bounded structured continuation record of user requests, file arguments, tool failures, latest todo/plan and unanswered user questions. It is redacted, used on summary failure, and appended to successful summaries.
- `packages/core/src/agent.test.ts` and `packages/core/src/compaction.test.ts`, regression tests for checkpoint failures and both compaction paths, including record cap and redaction.
- `docs/CORE1_REPORT.md`, this report.

## 3. Accessibility and CSS ratchet

Not applicable. This task did not change desktop UI or CSS. Before and after counts: not measured.

## 4. Visual QA notes

`npm run qa:visual` was not run. No desktop pages were changed. All configurations: not captured.

## 5. Fact vs Assumption

- **Fact:** `read_file` resolves paths inside the workspace before reading (`packages/tools-fs/src/index.ts:77-80`); the sensitive check runs on that resolved path (`packages/tools-fs/src/index.ts:79`). Thus an in-workspace alias resolving to a secret filename is denied.
- **Fact:** directory grep filters paths before opening files (`packages/tools-fs/src/search.ts:151`); glob filters paths before returning them (`packages/tools-fs/src/index.ts:130`).
- **Fact:** filesystem write tools have risk `write` (`packages/tools-fs/src/index.ts:172`, `:194`) and remain in the normal permission flow.
- **Fact:** checkpoint snapshot previously swallowed per-path exceptions (`packages/core/src/checkpoints.ts:70-76`); it now signals any incomplete capture, which the Agent reports without aborting the tool (`packages/core/src/agent.ts:367-376`).
- **Fact:** compaction threshold logic remains unchanged (`packages/core/src/compaction.ts:86-90`).
- **Fact:** command shells remain host child processes; **OS-level shell isolation is NOT done** (`packages/tools-fs/src/shell.ts:308-309,396-402`, existing behavior).
- **Assumption:** the desktop layout test failure may be stale due to concurrent desktop redesign work. It failed again in isolation, and desktop files are outside this task's ownership, so it remains unresolved here.

## 6. Not verified or skipped

- Full Vitest was run once. Focused reruns for all changed packages pass; the independent desktop layout assertion remains failing.
- CSS ratchet, accessibility, visual QA, desktop TypeScript, Vite build and Electron smoke were skipped because desktop was explicitly out of scope.
- The requested completion message was sent with `hc send t12`.

## 7. Leftovers and risks

- Secret-path blocking applies to the typed filesystem tools `read_file`, `grep` and `glob`. Arbitrary shell commands are not sandboxed or parsed for sensitive file reads; OS-level shell isolation remains outstanding.
- The full suite still has the desktop layout assertion noted above. The known background job timing test passed on isolated rerun.
- No matching row in `docs/DESIGN_SYSTEM.md` section 15 covers this core task; no UI stage status was changed.
