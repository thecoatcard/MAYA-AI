import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { LineReader, formatPermission, formatQuestion, parseAnswer } from "./prompt.js";

const fake = () => Object.assign(new EventEmitter(), { setPrompt() {}, prompt() {} });

describe("formatPermission", () => {
  it("shows the whole bash command, multi-line, unclipped", () => {
    const cmd = "echo " + "x".repeat(500) + "\nrm -rf /tmp/y";
    const t = formatPermission({ name: "bash", risk: "write" }, { command: cmd }, false);
    expect(t).toContain("x".repeat(500));
    expect(t).toContain("rm -rf /tmp/y");
  });
  it("shows overwrite for write_file (explicitly false when absent) and summarises content", () => {
    expect(formatPermission({ name: "write_file", risk: "write" }, { path: "a.txt", content: "hi" }, true)).toContain("overwrite: false");
    const t = formatPermission({ name: "write_file", risk: "write" }, { path: "a.txt", content: "z".repeat(9000), overwrite: true }, true);
    expect(t).toContain("overwrite: true");
    expect(t).toContain("<9000 chars>");
    expect(t.length).toBeLessThan(600);
  });
  it("redacts keys", () => {
    expect(formatPermission({ name: "bash", risk: "write" }, { command: "curl ?key=AIzaSyA1234567890abcdefghijklmnopqrstu" }, true)).not.toContain("AIza");
  });
});

describe("LineReader", () => {
  it("keeps lines that arrive while busy (piped input)", async () => {
    const rl = fake(); const r = new LineReader(rl);
    rl.emit("line", "one"); rl.emit("line", "two");
    expect(await r.read("> ")).toBe("one");
    expect(await r.read("> ")).toBe("two");
  });
  it("pending and future reads resolve null when input closes (permission prompt on closed stdin denies, not hangs)", async () => {
    const rl = fake(); const r = new LineReader(rl);
    const p = r.read("> ");
    rl.emit("close");
    expect(await p).toBeNull();
    expect(await r.read("> ")).toBeNull();
  });
  it("abort cancels a pending read; discard drops typed-ahead", async () => {
    const rl = fake(); const r = new LineReader(rl);
    const c = new AbortController();
    const p = r.read("> ", c.signal);
    c.abort();
    expect(await p).toBeNull();
    rl.emit("line", "ahead"); r.discard();
    const p2 = r.read("> "); rl.emit("line", "real");
    expect(await p2).toBe("real");
  });
});

const opts = [{ label: "PDF (Recommended)", description: "portable", value: "pdf" }, { label: "DOCX" }, { label: "Markdown" }];

describe("formatQuestion", () => {
  it("shows header, numbered options with descriptions and the answer hints", () => {
    const t = formatQuestion({ question: "Which format?", header: "Output", options: opts, multiSelect: true, allowFreeText: true });
    expect(t).toContain("Output");
    expect(t).toContain("? Which format?");
    expect(t).toContain("1. PDF (Recommended)");
    expect(t).toContain("portable");
    expect(t).toContain("3. Markdown");
    expect(t).toContain("Type a number (or several, comma-separated)");
    expect(t).toContain("or type your own answer");
    expect(t).toContain("s = skip");
  });
  it("free-text-only question has no option list; single-select says only a number", () => {
    const t = formatQuestion({ question: "Topic?", placeholder: "e.g. sales" });
    expect(t).not.toContain("1.");
    expect(t).toContain("Type your answer (e.g. sales)");
    const s = formatQuestion({ question: "q", options: opts, allowFreeText: false });
    expect(s).toContain("Type a number");
    expect(s).not.toContain("several");
    expect(s).not.toContain("own answer");
  });
});

describe("parseAnswer", () => {
  const single = { question: "q", options: opts, allowFreeText: false };
  it("picks by number (maps to value or label), blank and s skip", () => {
    expect(parseAnswer(single, "1")).toEqual({ kind: "answer", answer: { selected: ["pdf"] } });
    expect(parseAnswer(single, " 2 ")).toEqual({ kind: "answer", answer: { selected: ["DOCX"] } });
    expect(parseAnswer(single, "")).toEqual({ kind: "skip" });
    expect(parseAnswer(single, "S")).toEqual({ kind: "skip" });
    expect(parseAnswer(single, "skip")).toEqual({ kind: "skip" });
  });
  it("validates: out of range, several on single-select, text when not allowed", () => {
    expect(parseAnswer(single, "0").kind).toBe("invalid");
    expect(parseAnswer(single, "4").kind).toBe("invalid");
    expect(parseAnswer(single, "1,2").kind).toBe("invalid");
    expect(parseAnswer(single, "banana").kind).toBe("invalid");
  });
  it("multi-select accepts comma/space separated numbers, dedupes, rejects out of range", () => {
    const m = { question: "q", options: opts, multiSelect: true };
    expect(parseAnswer(m, "1,3")).toEqual({ kind: "answer", answer: { selected: ["pdf", "Markdown"] } });
    expect(parseAnswer(m, "2 2 1")).toEqual({ kind: "answer", answer: { selected: ["DOCX", "pdf"] } });
    expect(parseAnswer(m, "1,9").kind).toBe("invalid");
  });
  it("free text when allowed (with or without options); exact label also matches", () => {
    expect(parseAnswer({ question: "q" }, "the moon")).toEqual({ kind: "answer", answer: { text: "the moon" } });
    expect(parseAnswer({ question: "q", options: opts, allowFreeText: true }, "something else")).toEqual({ kind: "answer", answer: { text: "something else" } });
    expect(parseAnswer({ question: "q", options: opts }, "docx")).toEqual({ kind: "answer", answer: { selected: ["DOCX"] } });
    expect(parseAnswer({ question: "q" }, "x".repeat(5000)).kind).toBe("answer");
  });
  it("blank takes the default value when there is one", () => {
    expect(parseAnswer({ question: "q", defaultValue: "pdf", options: opts }, "")).toEqual({ kind: "answer", answer: { selected: ["pdf"] } });
    expect(parseAnswer({ question: "q", defaultValue: "hello" }, "")).toEqual({ kind: "answer", answer: { text: "hello" } });
    expect(parseAnswer({ question: "q", defaultValue: "hello" }, "s")).toEqual({ kind: "skip" });
  });
});
