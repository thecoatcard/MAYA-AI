import { describe, expect, it } from "vitest";
import { hasGrammar, highlight, SUPPORTED_LANGS } from "./highlight.js";

const cls = (code: string, lang: string) => highlight(code, lang).filter((t) => t.c).map((t) => `${t.c}:${t.v}`);
const join = (code: string, lang: string) => highlight(code, lang).map((t) => t.v).join("");

describe("highlighter", () => {
  it("is lossless for every language", () => {
    const sample = "const a = `x${1}` // c\n\"str\" 'q' 12.5 #x --flag $VAR <b a=\"1\">SELECT 1</b> -- sql\n+ add\n- del\n@@ hunk\n";
    for (const l of SUPPORTED_LANGS) expect(join(sample, l)).toBe(sample);
  });
  it("tags ts keywords, strings, numbers, comments, functions", () => {
    const t = cls('const x = foo("a", 42); // hi', "ts");
    expect(t).toContain("k:const");
    expect(t).toContain("f:foo");
    expect(t).toContain('s:"a"');
    expect(t).toContain("n:42");
    expect(t).toContain("c:// hi");
  });
  it("handles json keys vs string values", () => {
    const t = cls('{"a": "b", "n": 1, "t": true}', "json");
    expect(t).toContain('a:"a"');
    expect(t).toContain('s:"b"');
    expect(t).toContain("n:1");
    expect(t).toContain("k:true");
  });
  it("handles python, bash, powershell, sql, yaml, css, html, markdown, diff", () => {
    expect(cls("def f(x):\n  return None  # c", "python")).toEqual(expect.arrayContaining(["k:def", "k:return", "n:None", "c:# c"]));
    expect(cls("echo $HOME --force # x", "bash")).toEqual(expect.arrayContaining(["v:$HOME", "a:--force", "c:# x"]));
    expect(cls("Get-ChildItem -Path $p", "powershell")).toEqual(expect.arrayContaining(["f:Get-ChildItem", "a:-Path", "v:$p"]));
    expect(cls("SELECT * FROM t WHERE a = 'x'", "sql")).toEqual(expect.arrayContaining(["k:SELECT", "k:FROM", "k:WHERE", "s:'x'"]));
    expect(cls("name: x\nok: true # c", "yaml")).toEqual(expect.arrayContaining(["a:name", "n:true", "c:# c"]));
    expect(cls(".a { color: #fff; }", "css")).toEqual(expect.arrayContaining(["t:.a", "a:color", "n:#fff"]));
    expect(cls('<div class="x">', "html")).toEqual(expect.arrayContaining(["t:<div", "a:class", 's:"x"']));
    expect(cls("# Title\n**b**", "markdown")).toEqual(expect.arrayContaining(["k:# Title", "t:**b**"]));
    const d = cls("--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new", "diff");
    expect(d).toEqual(expect.arrayContaining(["del:-old", "add:+new"]));
  });
  it("falls back to plain text for unknown languages and huge input", () => {
    expect(highlight("x = 1", "brainfuck")).toEqual([{ c: null, v: "x = 1" }]);
    expect(highlight("a".repeat(50_000), "ts")).toHaveLength(1);
    expect(hasGrammar("TS")).toBe(true);
    expect(hasGrammar("nope")).toBe(false);
  });
  it("copes with unterminated strings and comments (streaming)", () => {
    expect(join('let s = "abc', "ts")).toBe('let s = "abc');
    expect(join("/* open", "ts")).toBe("/* open");
  });
});
