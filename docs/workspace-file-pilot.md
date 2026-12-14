# Guarded workspace file pilot

Off by default. In the native app, enable Chat with `COATCARD_DESKTOP_FILE_PILOT=1` or Voice with `COATCARD_DESKTOP_VOICE_FILE_PILOT=1`. Edits also require `COATCARD_DESKTOP_DURABLE_PILOT=1`; without recovery journaling the pilot is read-only. Browser development mode cannot enable the pilot.

The pilot only reads bounded UTF-8 files and proposes a small text edit. The exact preview requires one fresh approval. Before replacing a file the host records durable intent and revalidates the approved pre-image and run. A failed or uncertain outcome blocks further edits until reviewed, with no automatic replay.

The durable journal stores redacted outcome metadata, not file contents. Existing backup and journal files are left untouched; historical records are still recognized when detecting uncertain outcomes.
