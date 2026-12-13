# Everyday starters: local first, explicitly initiated

The initial work should replace generic empty-chat examples with a few useful starters, not introduce a new agent, schedule, permission mode or Undo feature. The review-only empty-chat UI fills the existing empty composer on click; a draft in progress is preserved and its starter buttons are disabled. Submission remains a separate action. Prompt wording describes the task, but is not a security boundary: before connecting any proactive surface, use a trusted no-tool/draft-only path or enforce an action deny policy at the tool router.

| Order | Starter | Reuse and boundary |
| --- | --- | --- |
| 1 | Notes to checklist | Paste/attach chosen notes; return text in Chat, no task creation. Keep unknown dates and owners unknown. |
| 2 | Weekly brief | Draft from explicitly supplied updates in Chat; no background scan or recurrence. Optional separate reviewed export later. |
| 3 | Meeting follow-up | Draft from provided notes only. No capturing audio, looking up attendees, emailing, or writing a provider draft. |
| 4 | Organize selected files | Preview a table of proposed paths using a supplied list. No scanning or moves. A real move flow, if separately wanted, requires owner scope, invariant checks, refusal on collision/stale inputs, exact confirmation and receipt. |
| 5 | Office output | Later, explicitly select an existing draft and request a new workspace-local .md/.docx/.pdf under a reviewed create-only path. Do not overwrite. Existing artifact preview and Office code are building blocks, not automatic authorization. |

Relevant seams: EmptyState onPick and ChatView draft; Composer/Mention attachment selection; TasksPage status/cancel; ArtifactsPage preview; packages/tools-office. Existing background Tasks are explicitly started, share the active workspace, and a restarted process does not resume previously running tasks. No existing recurring-work scheduler was found in the app entry points.

First release gate: click fills only empty draft (including no replacement of whitespace or concurrent typing), nothing runs until an explicit gesture, no provider/MCP/tool calls on the draft surface, no folder scan, microphone, hidden timer, outbound message or write. Keyboard labels, workspace-switch behavior, two-workspace fixture and stop/dismiss tests should use synthetic data. Keep Undo out of the workflow; if the user chooses to write in future, show the exact effect first and an outcome receipt afterward.

If proactive suggestions become useful, start with a visible, dismissible local suggestion triggered by user-provided material while Coatcard is open. Do not re-open it after dismissal. Any later time-based suggestion must be explicitly enabled, scoped, surface-only, with a visible next check and pause/stop. It must never autonomously send or mutate. This branch adds none of those mechanics.
