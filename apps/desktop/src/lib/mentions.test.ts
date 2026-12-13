import { describe, expect, it } from "vitest";
import {
  HIST_START, applySuggestion, extractMentions, findMention, findSlash, findTrigger, formatMention, historyStep, insertMention, isDesktopCommand, isRetiredDesktopCommand,
  parseSlashText, removeMention, slashHintName, stripAttachments, userHistory, workspaceRelative,
} from "./mentions.js";

const at = (text: string, marker = "|") => { const caret = text.indexOf(marker); return findMention(text.replace(marker, ""), caret); };

describe("findMention (trigger detection)", () => {
  it("opens at line start and after whitespace", () => {
    expect(at("@|")).toMatchObject({ query: "", range: { start: 0, end: 1 } });
    expect(at("@sr|")).toMatchObject({ query: "sr", range: { start: 0, end: 3 }, quoted: false });
    expect(at("look at @src/ap|")).toMatchObject({ query: "src/ap", range: { start: 8, end: 15 } });
    expect(at("line one\n@rea|")).toMatchObject({ query: "rea", range: { start: 9, end: 13 } });
    expect(at("a\t@x|")?.query).toBe("x");
  });
  it("ignores emails and mid-word @", () => {
    expect(at("mail me at user@exa|")).toBeNull();
    expect(at("a@|")).toBeNull();
    expect(at("foo@bar.com|")).toBeNull();
  });
  it("ignores @ after punctuation or an escape", () => {
    expect(at("(@src|")).toBeNull();
    expect(at("\\@src|")).toBeNull();
    expect(at("x,@src|")).toBeNull();
  });
  it("ignores code fences and backtick spans", () => {
    expect(at("```\n@sr|")).toBeNull();
    expect(at("```ts\nconst a = 1;\n```\n@sr|")?.query).toBe("sr");
    expect(at("use `@sr|")).toBeNull();
    expect(at("use `x` then @sr|")?.query).toBe("sr");
  });
  it("only looks at the token under the caret (multiple mentions)", () => {
    expect(at("@a.ts and @b|")).toMatchObject({ query: "b", range: { start: 10, end: 12 } });
    expect(at("@a|.ts and @b")).toMatchObject({ query: "a", range: { start: 0, end: 2 } });
    expect(at("@a.ts |and @b")).toBeNull();
  });
  it("closes once whitespace follows the token", () => {
    expect(at("@src/a.ts |")).toBeNull();
  });
  it("handles quoted paths with spaces", () => {
    expect(at('@"docs/Q3 re|')).toMatchObject({ query: "docs/Q3 re", quoted: true, range: { start: 0, end: 12 } });
    expect(at('see @"a b|"')).toMatchObject({ query: "a b", quoted: true, range: { start: 4, end: 10 } }); // closing quote is swallowed
    expect(at('@"a b"|')).toBeNull();
  });
});

describe("findSlash / slash trigger rules", () => {
  const sl = (t: string) => { const c = t.indexOf("|"); return findSlash(t.replace("|", ""), c); };
  it("opens only at the very start (after leading whitespace)", () => {
    expect(sl("/|")).toMatchObject({ query: "", range: { start: 0, end: 1 } });
    expect(sl("/rev|")).toMatchObject({ query: "rev" });
    expect(sl("  /rev|")).toMatchObject({ query: "rev", range: { start: 2, end: 6 } });
    expect(sl("hello /rev|")).toBeNull();
    expect(sl("/review |")).toBeNull();
    expect(sl("line\n/rev|")).toBeNull();
  });
  it("keeps namespaced names and rejects paths", () => {
    expect(sl("/frontend:comp|")?.query).toBe("frontend:comp");
    expect(sl("/usr/b|")).toBeNull();
  });
  it("extends the range over the rest of the word", () => {
    expect(findSlash("/rev", 3)).toMatchObject({ query: "re", range: { start: 0, end: 4 } });
  });
  it("findTrigger prefers slash at the start, otherwise mention", () => {
    expect(findTrigger("/he", 3)?.kind).toBe("slash");
    expect(findTrigger("x @he", 5)?.kind).toBe("mention");
    expect(findTrigger("plain", 5)).toBeNull();
  });
  it("parseSlashText / hint name / desktop commands", () => {
    expect(parseSlashText("/mode plan")).toEqual({ name: "mode", args: "plan" });
    expect(parseSlashText("/frontend:component Button")).toEqual({ name: "frontend:component", args: "Button" });
    expect(parseSlashText("no")).toBeNull();
    expect(slashHintName("/review ")).toBe("review");
    expect(slashHintName("/review")).toBe("review");
    expect(slashHintName("/review a.ts")).toBeNull();
    expect(isDesktopCommand("/clear")).toBe(true);
    expect(isDesktopCommand("/review x")).toBe(false);
  });
});

describe("applySuggestion (insertion and replacement)", () => {
  it("replaces the token and adds one trailing space", () => {
    const r = applySuggestion("see @sr here", { start: 4, end: 7 }, "@src/app.ts");
    expect(r).toEqual({ text: "see @src/app.ts here", caret: 16 });
  });
  it("end of text: adds a space and puts the caret after it", () => {
    const r = applySuggestion("@sr", { start: 0, end: 3 }, "@src/app.ts");
    expect(r).toEqual({ text: "@src/app.ts ", caret: 12 });
  });
  it("does not double the space when one follows", () => {
    const r = applySuggestion("@sr and more", { start: 0, end: 3 }, "@a.ts");
    expect(r).toEqual({ text: "@a.ts and more", caret: 6 });
  });
  it("directories keep the popup open: no space, caret stays in the token", () => {
    expect(applySuggestion("@sr", { start: 0, end: 3 }, "@src/")).toEqual({ text: "@src/", caret: 5 });
    expect(applySuggestion('@"my d', { start: 0, end: 6 }, '@"my dir/"')).toEqual({ text: '@"my dir/"', caret: 9 });
  });
  it("quoted insertText for paths with spaces", () => {
    expect(formatMention("docs/Q3 report.pdf")).toBe('@"docs/Q3 report.pdf"');
    expect(formatMention("src/a.ts")).toBe("@src/a.ts");
    const r = applySuggestion('@"docs/Q', { start: 0, end: 8 }, '@"docs/Q3 report.pdf"');
    expect(r.text).toBe('@"docs/Q3 report.pdf" ');
  });
  it("swallows the closing quote of the typed token", () => {
    const ctx = findMention('@"a b"', 5)!;
    expect(ctx.range.end).toBe(6);
    expect(applySuggestion('@"a b"', ctx.range, '@"a b.ts"').text).toBe('@"a b.ts" ');
  });
  it("slash insertText already ends with a space", () => {
    expect(applySuggestion("/rev", { start: 0, end: 4 }, "/review ", false)).toEqual({ text: "/review ", caret: 8 });
    expect(applySuggestion("/rev now", { start: 0, end: 4 }, "/review ", false)).toEqual({ text: "/review now", caret: 8 });
  });
  it("adds the @ when the backend omits it", () => {
    expect(applySuggestion("@a", { start: 0, end: 2 }, "a.ts").text).toBe("@a.ts ");
  });
  it("insertMention pads with spaces", () => {
    expect(insertMention("fix", 3, "@a.ts")).toEqual({ text: "fix @a.ts ", caret: 10 });
    expect(insertMention("", 0, "@a.ts")).toEqual({ text: "@a.ts ", caret: 6 });
  });
});

describe("extractMentions (chips)", () => {
  it("finds completed tokens in order", () => {
    const t = extractMentions("compare @src/a.ts#L10-20 with @docs/ and @reviewer.");
    expect(t.map((x) => [x.path, x.kind, x.lines])).toEqual([["src/a.ts", "file", "L10-20"], ["docs/", "dir", undefined], ["reviewer", "file", undefined]]);
  });
  it("strips trailing punctuation", () => {
    expect(extractMentions("see @a.ts, then @b.ts.").map((x) => x.path)).toEqual(["a.ts", "b.ts"]);
    expect(extractMentions("(@a.ts)")).toEqual([]); // not after whitespace
  });
  it("skips emails, code and escapes", () => {
    expect(extractMentions("mail a@b.com and `@x.ts` and \\@y.ts")).toEqual([]);
    expect(extractMentions("```\n@x.ts\n```\n@z.ts").map((x) => x.path)).toEqual(["z.ts"]);
  });
  it("handles quoted paths and agents", () => {
    const t = extractMentions('@"docs/Q3 report.pdf" and @agent-reviewer');
    expect(t[0]).toMatchObject({ path: "docs/Q3 report.pdf", quoted: true, kind: "file" });
    expect(t[1]).toMatchObject({ path: "agent-reviewer", kind: "agent" });
  });
  it("ignores empty or unterminated quotes", () => {
    expect(extractMentions('@"" and @"abc')).toEqual([]);
  });
  it("removeMention deletes the token and one space", () => {
    const text = "fix @a.ts now";
    const [tok] = extractMentions(text);
    expect(removeMention(text, tok!)).toEqual({ text: "fix now", caret: 4 });
    const end = "fix @a.ts";
    expect(removeMention(end, extractMentions(end)[0]!)).toEqual({ text: "fix", caret: 3 });
  });
});

describe("stripAttachments", () => {
  it("cuts at the attached-context block", () => {
    expect(stripAttachments("fix @a.ts\n\n<attached-context>\nfile a.ts\n</attached-context>")).toBe("fix @a.ts");
  });
  it("cuts at the agent instruction", () => {
    expect(stripAttachments("ask @agent-reviewer\n\nThe user mentioned @agent-reviewer. Delegate.")).toBe("ask @agent-reviewer");
  });
  it("takes the earliest marker and leaves plain text alone", () => {
    expect(stripAttachments("a\n\nThe user mentioned @agent-x\n\n<attached-context>b")).toBe("a");
    expect(stripAttachments("hello\n\nworld")).toBe("hello\n\nworld");
  });
});

describe("workspaceRelative", () => {
  it("converts absolute paths inside the folder", () => {
    expect(workspaceRelative("C:\\Projects\\VideoAi\\out\\a b.pdf", "C:\\Projects\\VideoAi")).toBe("out/a b.pdf");
    expect(workspaceRelative("c:/projects/videoai/x.ts", "C:\\Projects\\VideoAi\\")).toBe("x.ts");
  });
  it("rejects paths outside or escaping", () => {
    expect(workspaceRelative("C:\\Other\\x.ts", "C:\\Projects\\VideoAi")).toBeNull();
    expect(workspaceRelative("C:\\Projects\\VideoAi2\\x.ts", "C:\\Projects\\VideoAi")).toBeNull();
    expect(workspaceRelative("../x.ts", "C:\\Projects\\VideoAi")).toBeNull();
  });
  it("passes through relative paths", () => { expect(workspaceRelative("out/a.pdf", "/w")).toBe("out/a.pdf"); });
});

describe("history navigation", () => {
  const h = ["one", "two", "three"];
  it("Up in an empty box recalls the newest, then older ones, stopping at the oldest", () => {
    let r = historyStep(HIST_START, h, "up", "")!;
    expect(r.text).toBe("three");
    r = historyStep(r.state, h, "up", r.text)!; expect(r.text).toBe("two");
    r = historyStep(r.state, h, "up", r.text)!; expect(r.text).toBe("one");
    r = historyStep(r.state, h, "up", r.text)!; expect(r.text).toBe("one");
  });
  it("Down walks forward and restores the draft", () => {
    let r = historyStep(HIST_START, h, "up", "")!;
    r = historyStep(r.state, h, "up", r.text)!;
    r = historyStep(r.state, h, "down", r.text)!; expect(r.text).toBe("three");
    r = historyStep(r.state, h, "down", r.text)!; expect(r.text).toBe(""); expect(r.state).toEqual(HIST_START);
  });
  it("does nothing when the box has text or there is no history", () => {
    expect(historyStep(HIST_START, h, "up", "typing")).toBeNull();
    expect(historyStep(HIST_START, [], "up", "")).toBeNull();
    expect(historyStep(HIST_START, h, "down", "")).toBeNull();
  });
  it("an edited recalled message is no longer navigation", () => {
    const r = historyStep(HIST_START, h, "up", "")!;
    expect(historyStep(r.state, h, "up", r.text + "!")).toBeNull();
  });
  it("userHistory strips expansion, blanks and consecutive duplicates", () => {
    expect(userHistory(["a", "a", "  ", "b\n\n<attached-context>x", "a"])).toEqual(["a", "b", "a"]);
  });
});

it("retires only the exact file Undo and checkpoints commands", () => {
  for (const text of ["/undo", "  /UnDo arg", "/checkpoints", "/CHECKPOINTS latest"]) {
    expect(isRetiredDesktopCommand(text)).toBe(true);
    expect(isDesktopCommand(text)).toBe(false);
  }
  for (const text of ["/undo-note", "explain /undo", "/mode plan", "undo my typing"]) {
    expect(isRetiredDesktopCommand(text)).toBe(false);
  }
});
