import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageList } from "./MessageList.js";
import { reduceTurns } from "../hooks/useTurns.js";

it("renders the actual ten previews immediately and keeps them expanded after a failed summary", () => {
  const turnId = "inbox";
  const rows = Array.from({ length: 10 }, (_, i) => ({
    sender: "example@test.invalid", subject: "Subject " + i, date: "2026-12-17", preview: "<b>example</b>",
  }));
  let turns = reduceTurns({}, "turn.start", { turnId });
  turns = reduceTurns(turns, "turn.progress", { turnId, message: "Gmail returned 10 messages.", phase: "processing", rows });
  const render = () => renderToStaticMarkup(<MessageList items={[{ kind: "work", id: "row", turnId }]} turns={turns} />);
  const pending = render();
  expect(pending).toContain("Gmail returned 10 messages.");
  expect(pending).toContain("Subject 9");
  expect(pending).toContain("2026-12-17");
  expect(pending).toContain("example@test.invalid");
  expect(pending.match(/&lt;b&gt;example&lt;\/b&gt;/g)).toHaveLength(10);
  turns = reduceTurns(turns, "turn.end", { turnId, outcome: "failed" });
  expect(render()).toMatch(/<details[^>]*open/);
});
