/**
 * Tiny bridge so something outside a composer (a toast action, an image menu) can put text into the message box that is on screen.
 * Composers register while mounted (the Tasks box registers last, so it wins on the Tasks page); the newest registration gets the text.
 */
type Insert = (text: string) => boolean | void;
const handlers: Insert[] = [];

export function registerComposerInsert(fn: Insert): () => void {
  handlers.push(fn);
  return () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); };
}

/** True when a composer took the text. */
export function insertIntoComposer(text: string): boolean {
  for (let i = handlers.length - 1; i >= 0; i--) if (handlers[i]!(text) !== false) return true;
  return false;
}

/** Append `text` (usually "@file.png") to a draft with sensible spacing. */
export function appendToDraft(draft: string, text: string): string {
  if (!draft) return `${text} `;
  return `${draft}${/\s$/.test(draft) ? "" : " "}${text} `;
}
