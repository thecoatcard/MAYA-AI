/** Stateful sidecar navigation must execute in issue order, even when the UI discards an older result. */
export function createConversationQueue() {
  let tail = Promise.resolve();
  return (operation: () => Promise<void>) => {
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  };
}

export function composeAttachments(value: string, files: readonly { name: string; text: string }[], hasImage: boolean): string | null {
  const text = value.trim();
  if (!text && !files.length) return hasImage ? "" : null;
  const parts = files.map(({ name, text }) => {
    const longest = [...text.matchAll(/(?:^|\n)(`{3,})(?=\r?\n|$)/g)].reduce((len, match) => Math.max(len, match[1]!.length), 2);
    const fence = "`".repeat(longest + 1);
    return "Attached file " + name.replace(/[\r\n]/g, " ") + ":\n" + fence + "\n" + text + "\n" + fence;
  });
  return [...parts, ...(text ? [text] : [])].join("\n\n");
}

export function dropCaret(original: string, latest: string, atDrop: number, current?: number) {
  return original === latest ? atDrop : (current ?? latest.length);
}

/** A delayed delete can clear its original thread, never a subsequent selection. */
export const shouldClearDeletedConversation = (deleted: string, active: string | null, original: number, current: number) =>
  deleted === active && original === current;
