import { describe, expect, it, vi } from "vitest";
import { deleteReviewedConversations, reviewConversations } from "./conversationReview.js";

describe("reviewed conversation deletion", () => {
  it("does not delete conversations added after opening confirmation", async () => {
    const list = [{ id: "fixture-a" }, { id: "fixture-b" }];
    const remove = vi.fn(async () => ({ ok: true }));
    const review = reviewConversations(1, "fixture-folder", list);
    expect(remove).not.toHaveBeenCalled(); // canceling review never invokes deletion
    list.push({ id: "fixture-c" });
    await expect(deleteReviewedConversations(review, () => true, remove))
      .resolves.toEqual({ deleted: 2, confirmedIds: ["fixture-a", "fixture-b"], failed: 0, unconfirmed: 0, skipped: 0 });
    expect(remove.mock.calls).toEqual([["fixture-a"], ["fixture-b"]]);
  });
  it("starts no deletions after the workspace or account changes", async () => {
    const remove = vi.fn();
    const review = reviewConversations(1, "fixture-folder", [{ id: "fixture-a" }]);
    await expect(deleteReviewedConversations(review, () => false, remove))
      .resolves.toEqual({ deleted: 0, confirmedIds: [], failed: 0, unconfirmed: 0, skipped: 1 });
    expect(remove).not.toHaveBeenCalled();
  });
  it("reports a partial outcome and stops after scope changes in flight", async () => {
    let sameScope = true;
    const review = reviewConversations(1, "fixture-folder", ["a", "b", "c", "d"].map(id => ({ id })));
    const remove = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false })
      .mockImplementationOnce(async () => { sameScope = false; return { ok: true }; });
    await expect(deleteReviewedConversations(review, () => sameScope, remove))
      .resolves.toEqual({ deleted: 1, confirmedIds: ["a"], failed: 1, unconfirmed: 1, skipped: 1 });
    expect(remove.mock.calls).toEqual([["a"], ["b"], ["c"]]);
  });
  it("rejects unavailable or malformed lists and treats an authoritative empty list as empty", () => {
    expect(() => reviewConversations(1, "fixture-folder", null)).toThrow(/verify/);
    expect(() => reviewConversations(1, "fixture-folder", [{}])).toThrow(/verify/);
    expect(reviewConversations(1, "fixture-folder", []).ids).toEqual([]);
  });
});
