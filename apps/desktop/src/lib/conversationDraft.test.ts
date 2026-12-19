import { describe, expect, it } from "vitest";
import { composeAttachments, createConversationQueue, dropCaret, shouldClearDeletedConversation } from "./conversationDraft.js";

describe("conversation drafts", () => {
  it("serializes a stateful fake sidecar so the next send addresses the newest requested conversation", async () => {
    let backend = "previous";
    let rendered = backend;
    let latest = 0;
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    const operations: string[] = [];
    const enqueue = createConversationQueue();
    const open = (id: string) => {
      const token = ++latest;
      return enqueue(async () => {
        operations.push("begin:" + id);
        if (id === "A") await wait;
        backend = id;
        operations.push("selected:" + id);
        if (token === latest) rendered = id;
      });
    };
    const a = open("A");
    await Promise.resolve();
    const b = open("B");
    expect(rendered).toBe("previous");
    expect(operations).toEqual(["begin:A"]);
    release();
    await Promise.all([a, b]);
    const send = () => backend;
    expect(send()).toBe("B");
    expect(rendered).toBe("B");
    expect(operations).toEqual(["begin:A", "selected:A", "begin:B", "selected:B"]);
  });

  it("does not poison the queue on failure", async () => {
    const enqueue = createConversationQueue();
    const rejected = enqueue(async () => { throw new Error("offline fixture"); });
    const next = enqueue(async () => {});
    await expect(rejected).rejects.toThrow("offline fixture");
    await expect(next).resolves.toBeUndefined();
  });

  it("includes file text with or without a separate prompt or image", () => {
    const files = [{ name: "synthetic.txt", text: "synthetic body" }];
    expect(composeAttachments(" ", files, false)).toContain("synthetic body");
    expect(composeAttachments("", files, true)).toBe(composeAttachments("", files, false));
    expect(composeAttachments("hello", files, true)).toMatch(/synthetic body[\s\S]+hello$/);
    expect(composeAttachments("", [], true)).toBe("");
    expect(composeAttachments("", [], false)).toBeNull();
  });

  it("keeps the captured drop caret until the draft changes, then inserts into the live selection", () => {
    expect(dropCaret("prior content", "prior content", 2, 10)).toBe(2);
    expect(dropCaret("prior", "new typed content", 2, 8)).toBe(8);
    expect(dropCaret("prior", "new", 2)).toBe(3);
  });
});

it("only clears a deleted conversation when that exact selection is still current", () => {
  expect(shouldClearDeletedConversation("A", "A", 2, 2)).toBe(true);
  expect(shouldClearDeletedConversation("A", "B", 2, 3)).toBe(false);
  expect(shouldClearDeletedConversation("A", "A", 2, 4)).toBe(false);
});
