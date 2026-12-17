export type ConversationReview = Readonly<{ scope: number; cwd: string; ids: readonly string[] }>;

export function reviewConversations(scope: number, cwd: string, data: unknown): ConversationReview {
  if (!Array.isArray(data) || data.some(row => !row || typeof row.id !== "string" || !row.id.trim())) {
    throw new Error("Could not verify the conversation list.");
  }
  return Object.freeze({ scope, cwd, ids: Object.freeze([...new Set<string>(data.map(row => row.id))]) });
}

export async function deleteReviewedConversations(
  review: ConversationReview,
  isCurrent: () => boolean,
  remove: (id: string) => Promise<unknown>,
) {
  let deleted = 0, failed = 0, unconfirmed = 0;
  const confirmedIds: string[] = [];
  for (const id of review.ids) {
    if (!isCurrent()) break;
    try {
      const response = await remove(id);
      if (!isCurrent()) { unconfirmed++; break; }
      if (response && typeof response === "object" && "ok" in response && response.ok === true) { deleted++; confirmedIds.push(id); }
      else if (response && typeof response === "object" && "ok" in response && response.ok === false) failed++;
      else unconfirmed++;
    } catch {
      if (!isCurrent()) { unconfirmed++; break; }
      unconfirmed++;
    }
  }
  return { deleted, failed, unconfirmed, confirmedIds, skipped: review.ids.length - deleted - failed - unconfirmed };
}
