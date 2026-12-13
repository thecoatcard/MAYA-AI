/** A reviewed catalog of composer text only. No tool names, path inputs, workflow grants or scheduling. */
const starters = [
  {
    id: "notes-checklist",
    title: "Turn notes into a checklist",
    prompt: "Turn only the notes I provide below into a checklist. Keep agreed actions separate from open questions, and mark missing owners or dates as unspecified. Reply in chat only. Do not open other files, contact anyone, create tasks, or change anything. If no notes are included, ask me to paste them.",
  },
  {
    id: "weekly-brief",
    title: "Draft my weekly brief",
    prompt: "Draft a weekly brief using only the updates I provide below. Use three sections: Done, Blocked, and Next. Flag any item that needs confirmation rather than making assumptions. Reply in chat only. Do not fetch other information, save files, schedule anything, or send the brief. If no updates are included, ask me for them.",
  },
  {
    id: "follow-up-draft",
    title: "Draft a meeting follow-up",
    prompt: "Use only the meeting notes I provide below to draft a short follow-up. List decisions, actions, and any deadlines exactly as noted. Ask if anything important is unclear. Put the draft in chat only; do not look up people, choose recipients, contact anyone, send a message, or save a draft elsewhere.",
  },
  {
    id: "file-preview",
    title: "Preview a file organization plan",
    prompt: "Using only the filenames or descriptions I provide below, propose an organization plan in chat. List each proposed destination alongside its original filename, flag uncertain items, and leave them unchanged. Do not open, scan, create, rename, move, or delete anything. If no files are listed, ask me to paste a list.",
  },
] as const;

export function everydayStarterOptions() {
  return starters.map(({ id, title }) => ({ id, title }));
}

type DraftChoice = { status: "filled"; draft: string } | { status: "draft-exists" | "unknown" };

/** Intended for an explicit UI selection. Never overwrites a draft, sends a turn or widens mode/scope. */
export function chooseEverydayStarter(id: unknown, currentDraft: string): DraftChoice {
  const starter = starters.find((option) => option.id === id);
  if (!starter) return { status: "unknown" };
  if (currentDraft.length > 0) return { status: "draft-exists" };
  return { status: "filled", draft: starter.prompt };
}
