# Durable workspace file pilot (review-only)

This pilot remains off by default. To run a native Electron review build against a disposable project, set the **launcher environment** `COATCARD_DESKTOP_DURABLE_PILOT=1` and either `COATCARD_DESKTOP_FILE_PILOT=1` (Chat), `COATCARD_DESKTOP_VOICE_FILE_PILOT=1` (Voice), or both. The browser HTTP development bridge cannot enable these flags. Without the durable flag, the existing pilot behavior is unchanged. Legacy Chat, Voice, CLI and background tasks do not opt in automatically.

The pilot offers only small workspace text reads and edits. When a user approves an exact edit, it verifies its pre-image and saves the undo checkpoint, syncs a bounded intent to the local ledger, verifies the pre-image and workspace claim again, and performs one atomic replacement of the target. It only reports success after its outcome is recorded. Undo is an explicit UI action and uses the same ledger and current-file validation.

Recovery status contains opaque attempt identifiers, hashed run/call identifiers, times, surface, operation and outcome. It never contains file paths, bytes, preview text or approval proofs. The private undo checkpoint is separate and may contain the approved file's prior bytes.

The local workspace claim is exclusive among cooperating pilot processes sharing the same canonical workspace. A stale or replaced claim, an interrupted or unknown action, or an unavailable ledger blocks further pilot edits and Undo. The app neither replays nor guesses an interrupted action, and never steals or automatically clears stale ownership. Inspect the files and status; use a fresh disposable workspace to continue testing without disturbing evidence.

This is not an OS sandbox, a lock against unrelated processes, or a cross-device/stale-shared-filesystem coordination guarantee. A disposable Linux process test interrupted the pilot after atomic replacement and before receipt sync. It verified the resulting unknown outcome and blocked replay; this is not a device power-loss guarantee. Native Windows Electron, mic, actual on-screen approval, and packaging smoke checks are separate from automated fixtures.
