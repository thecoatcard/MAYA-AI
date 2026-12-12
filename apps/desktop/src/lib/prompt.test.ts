import { describe, expect, it } from "vitest";
import { withAttachments, promptError } from "./prompt.js";

describe("composer preflight", () => {
  it("preserves text attachments even when there is no typed caption", () => {
    expect(withAttachments([{ name: "note.txt", text: "hello" }], "  ")).toBe("Attached file note.txt:\n```\nhello\n```");
  });
  it.each([["chat", 50_000], ["voice", 10_000], ["task", 20_000]] as const)("checks the complete %s prompt including its envelope", (mode, limit) => {
    const text = "x".repeat(limit);
    expect(promptError(text, mode)).toBeNull();
    expect(promptError(withAttachments([{ name: "note.txt", text }], ""), mode)).toContain("limit");
  });
});
