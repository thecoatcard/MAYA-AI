export interface NotesDraft {
  text: string;
  saved: string;
  changedOnDisk: boolean;
}

/** New disk content replaces a clean editor, never an unsaved draft. */
export function acceptNotesRead(old: NotesDraft | undefined, content: string): NotesDraft {
  if (!old || old.text === old.saved || old.text === content) {
    return { text: content, saved: content, changedOnDisk: false };
  }
  return { text: old.text, saved: content, changedOnDisk: old.changedOnDisk || old.saved !== content };
}

/** Record only the submitted bytes as saved, preserving edits that happened in flight. */
export function acceptNotesSave(old: NotesDraft | undefined, content: string): NotesDraft {
  return { text: old?.text ?? content, saved: content, changedOnDisk: false };
}
