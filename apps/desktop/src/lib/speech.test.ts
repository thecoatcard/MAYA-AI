import { describe, expect, it } from "vitest";
import { speechChunks, stripMarkdown } from "./speech.js";

describe("stripMarkdown", () => {
  it("removes formatting", () => {
    expect(stripMarkdown("# Title\n\nSome **bold** and `code` and [a link](http://x.y).\n\n- one\n- two\n\n```ts\nconst a=1;\n```\nDone")).toBe("Title Some bold and code and a link. one two Done");
  });
});

describe("speechChunks", () => {
  it("splits long replies at sentence boundaries without dropping text", () => {
    const first = "Gemini can read this aloud. ".repeat(80).trimEnd();
    const second = "दूसरा वाक्य। ".repeat(60).trimEnd();
    const chunks = [...speechChunks(`${first} ${second}`)];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toMatch(/[.।]$/);
    expect(chunks.every((chunk) => chunk.length <= 2400)).toBe(true);
    expect(chunks.join(" ")).toBe(`${first} ${second}`);
  });

  it("keeps surrogate pairs intact when a long token has no word boundary", () => {
    const text = `${"a".repeat(2399)}😀tail`;
    const chunks = [...speechChunks(text)];
    expect(chunks).toEqual(["a".repeat(2399), "😀tail"]);
    expect([...speechChunks("```ts\nconst a = 1;\n```")]).toEqual([]);
  });
});
