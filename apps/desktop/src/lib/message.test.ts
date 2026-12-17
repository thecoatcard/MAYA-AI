import { describe, expect, it } from "vitest";
import type { ChatItem } from "./types.js";
import type { TurnsState } from "../hooks/useTurns.js";
import { groupRows, splitAttachments, toPlainText, windowRows } from "./message.js";

const turn = (id: string, extra = {}) => ({ id, startedAt: 1, done: true, steps: [], ...extra });

describe("groupRows", () => {
  it("folds model text and tool chips into the turn and tracks the previous user text", () => {
    const items: ChatItem[] = [
      { kind: "msg", id: "1", role: "user", text: "hello" },
      { kind: "work", id: "2", turnId: "t1" },
      { kind: "tool", id: "3", name: "bash", status: "run", turnId: "t1" },
      { kind: "msg", id: "4", role: "model", text: "hi", turnId: "t1" },
      { kind: "tool", id: "5", name: "x", status: "run" },
      { kind: "notice", id: "6", text: "oops" },
    ];
    const rows = groupRows(items, { t1: turn("t1") } as TurnsState);
    expect(rows.map((r) => r.kind)).toEqual(["user", "turn", "tool", "notice"]);
    const t = rows[1]!;
    expect(t.kind === "turn" && t.msgs.map((m) => m.id)).toEqual(["4"]);
    expect(t.kind === "turn" && t.prevUser).toMatchObject({ id: "1", text: "hello" });
  });
  it("renders plain model messages (loaded sessions) and voice turns", () => {
    const rows = groupRows([
      { kind: "msg", id: "1", role: "user", text: "q" }, { kind: "msg", id: "2", role: "model", text: "a" },
      { kind: "work", id: "3", turnId: "voice:1" },
    ], { "voice:1": turn("voice:1", { voice: true }) } as TurnsState);
    expect(rows.map((r) => r.kind)).toEqual(["user", "model", "voice"]);
  });
  it("drops work items without a turn", () => {
    expect(groupRows([{ kind: "work", id: "w", turnId: "none" }], {})).toEqual([]);
  });
});

describe("splitAttachments", () => {
  it("extracts attached file preambles", () => {
    const text = "Attached file a.txt:\n```\nhello\n```\n\nAttached file b.md:\n```\n# x\n```\n\nWhat is this?";
    expect(splitAttachments(text)).toEqual({ files: ["a.txt", "b.md"], body: "What is this?" });
    expect(splitAttachments("plain")).toEqual({ files: [], body: "plain" });
  });
});

describe("toPlainText", () => {
  it("strips markdown syntax", () => {
    const out = toPlainText("# Title\n\n**bold** and `code` and [l](https://a.b)\n\n```ts\nx\n```\n> [!NOTE]\n> hi");
    expect(out).toContain("Title");
    expect(out).toContain("bold and code and l (https://a.b)");
    expect(out).not.toContain("```");
    expect(out).not.toContain("[!NOTE]");
  });
});

describe("windowRows", () => {
  it("keeps the tail and reports hidden count", () => {
    expect(windowRows([1, 2, 3, 4, 5], 3)).toEqual({ rows: [3, 4, 5], hidden: 2 });
    expect(windowRows([1, 2], 3)).toEqual({ rows: [1, 2], hidden: 0 });
  });
});
