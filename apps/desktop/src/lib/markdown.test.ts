import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Markdown, looksLikePath, parseBlocks, parseInline, safeHref, safeImageSrc, splitRow } from "./markdown.js";

// When run from the repo root vite inlines its own copy of React, which breaks hooks under react-dom/server.
// Pin React to the single CJS instance react-dom uses.
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  const cjs = createRequire(import.meta.url)("react");
  return { ...cjs, default: cjs };
});

const html = (t: string, streaming = false) => renderToStaticMarkup(createElement(Markdown, { text: t, streaming }));

describe("markdown renderer", () => {
  it("renders paragraphs, bold, inline code and lists", () => {
    const out = html("Hello **world** and `code`\n\n- a\n- b\n\n1. one\n2. two");
    expect(out).toContain("<strong>world</strong>");
    expect(out).toContain('<code class="md-code">code</code>');
    expect(out).toMatch(/<ul><li><div class="md-li">a<\/div><\/li><li><div class="md-li">b<\/div><\/li><\/ul>/);
    expect(out).toMatch(/<ol><li><div class="md-li">one<\/div><\/li><li><div class="md-li">two<\/div><\/li><\/ol>/);
  });
  it("renders fenced code verbatim, even unclosed", () => {
    expect(parseBlocks("```ts\nconst a = 1 < 2;\n```")[0]).toMatchObject({ t: "code", lang: "ts", text: "const a = 1 < 2;", closed: true });
    expect(parseBlocks("```\nstreaming")[0]).toMatchObject({ t: "code", text: "streaming", closed: false });
    expect(html("```\n**not bold**\n```")).not.toContain("<strong>");
  });
  it("escapes raw HTML", () => {
    const out = html('<script>alert(1)</script> <img src=x onerror="alert(1)">');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;script&gt;");
  });
  it("escapes HTML inside code blocks and inline code", () => {
    expect(html("```html\n<b>x</b>\n```")).toContain("&lt;");
    expect(html("```html\n<b>x</b>\n```")).not.toContain("<b>x");
    expect(html("`<i>`")).toContain("&lt;i&gt;");
  });
  it("rejects dangerous link schemes", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,x")).toBeNull();
    expect(safeHref(" JaVaScRiPt:alert(1)")).toBeNull();
    expect(safeHref("vbscript:x")).toBeNull();
    expect(safeHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeHref("mailto:a@b.co")).toBe("mailto:a@b.co");
    const out = html("[click](javascript:alert(1)) [ok](https://example.com) [d](data:text/html;base64,AAAA)");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("data:");
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('rel="noreferrer noopener"');
    expect(out).toContain('target="_blank"');
  });
  it("cannot break out of attributes", () => {
    const out = html('[x](https://a.com/"onmouseover="alert(1))');
    expect(out).not.toContain('onmouseover="');
  });
  it("autolinks bare URLs without trailing punctuation", () => {
    expect(parseInline("see https://a.com/x.")[1]).toMatchObject({ t: "a", href: "https://a.com/x" });
  });
  it("handles headings (h1 -> h2 so the page keeps one h1) and quotes", () => {
    const out = html("# Title\n## Sub\n> quoted");
    expect(out).toContain('<h2 class="md-h md-h1">Title</h2>');
    expect(out).toContain('<h3 class="md-h md-h2">Sub</h3>');
    expect(out).toContain("<blockquote><p>quoted</p></blockquote>");
    expect(out).not.toContain('id="');
  });
  it("renders strikethrough, escapes and emphasis variants", () => {
    const out = html("~~gone~~ _it_ *also* \\*lit\\* snake_case_name");
    expect(out).toContain("<del>gone</del>");
    expect(out).toContain("<em>it</em>");
    expect(out).toContain("<em>also</em>");
    expect(out).toContain("*lit*");
    expect(out).toContain("snake_case_name");
  });
  it("renders horizontal rules", () => { expect(html("a\n\n---\n\nb")).toContain('<hr class="md-hr"/>'); });
});

describe("lists", () => {
  it("nests lists and keeps ordered start", () => {
    const out = html("1. one\n   - nested a\n   - nested b\n2. two\n\n3. three");
    expect(out).toContain("<ol>");
    expect(out).toContain("<ul><li><div class=\"md-li\">nested a</div></li>");
    expect(out).toContain("two");
    expect(out).toContain("three");
    expect(html("3. a\n4. b")).toContain('<ol start="3">');
  });
  it("renders task lists", () => {
    const out = html("- [x] done\n- [ ] todo");
    expect(out).toContain("md-tasks");
    expect(out).toContain("md-task done");
    expect(out).toContain('aria-label="not done"');
    expect(out).toContain("done</div>");
  });
  it("separates ordered and unordered lists", () => {
    expect(parseBlocks("- a\n1. b").map((b) => b.t)).toEqual(["list", "list"]);
  });
});

describe("tables", () => {
  const T = "| Name | Qty | Note |\n| :--- | ---: | :---: |\n| a | 1 | x |\n| b | 22 | y |";
  it("parses alignment and rows", () => {
    const [b] = parseBlocks(T);
    expect(b).toMatchObject({ t: "table", align: ["left", "right", "center"] });
    expect((b as any).rows).toHaveLength(2);
  });
  it("renders a scroll wrapper, header cells and aligned cells", () => {
    const out = html(T);
    expect(out).toContain('class="md-table-wrap"');
    expect(out).toMatch(/<th scope="col"[^>]*>Name<\/th>/);
    expect(out).toContain('class="al-right"');
    expect(out).toContain('class="al-center"');
    expect(out).toContain("<td");
  });
  it("supports escaped pipes and code spans with pipes", () => {
    expect(splitRow("| a \\| b | `x|y` | c |")).toEqual(["a | b", "`x|y`", "c"]);
  });
  it("does not treat pipes in plain prose as a table", () => {
    expect(parseBlocks("a | b\n\nplain").map((b) => b.t)).toEqual(["p", "p"]);
  });
  it("pads short rows and keeps inline markup in cells", () => {
    const out = html("| a | b |\n|---|---|\n| **x** |");
    expect(out).toContain("<strong>x</strong>");
    expect((out.match(/<td/g) ?? []).length).toBe(2);
  });
  it("neutralises HTML and bad links injected in cells", () => {
    const out = html("| h |\n|---|\n| <img src=x onerror=alert(1)> [a](javascript:alert(1)) <script>x</script> |");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("javascript:");
    expect(out).toContain("&lt;img");
  });
});

describe("callouts and quotes", () => {
  it("renders GitHub callouts with icon and body", () => {
    for (const k of ["NOTE", "TIP", "WARNING", "IMPORTANT", "CAUTION"]) {
      const out = html(`> [!${k}]\n> Be **careful**`);
      expect(out).toContain(`md-callout-${k.toLowerCase()}`);
      expect(out).toContain('role="note"');
      expect(out).toContain("<svg");
      expect(out).toContain("<strong>careful</strong>");
    }
  });
  it("keeps normal quotes as blockquotes", () => {
    expect(parseBlocks("> hello\n> world")[0]).toMatchObject({ t: "quote" });
  });
});

describe("links, images and paths", () => {
  it("allows only https images", () => {
    expect(safeImageSrc("https://a.com/x.png")).toBe("https://a.com/x.png");
    expect(safeImageSrc("http://a.com/x.png")).toBeNull();
    expect(safeImageSrc("javascript:alert(1)")).toBeNull();
    expect(safeImageSrc("data:image/svg+xml;base64,AAAA")).toBeNull();
    const ok = html("![logo](https://a.com/x.png)");
    expect(ok).toContain('<img class="md-img" src="https://a.com/x.png" alt="logo"');
    expect(ok).toMatch(/referrer-?policy="no-referrer"/i);
    const bad = html("![evil](http://a.com/x.png) ![x](data:image/png;base64,AA)");
    expect(bad).not.toContain("<img");
  });
  it("styles file-path-looking inline code", () => {
    expect(looksLikePath("src/lib/markdown.tsx")).toBe(true);
    expect(looksLikePath("C:\\Users\\me\\a.txt")).toBe(true);
    expect(looksLikePath("package.json")).toBe(true);
    expect(looksLikePath("const a = 1")).toBe(false);
    expect(looksLikePath("foo()")).toBe(false);
    expect(looksLikePath("hello")).toBe(false);
    expect(html("`src/a/b.ts`")).toContain("md-code md-path");
    expect(html("`value`")).not.toContain("md-path");
  });
  it("does not let alt text or labels inject markup", () => {
    const out = html('![<script>alert(1)</script>](https://a.com/x.png)');
    expect(out).not.toContain("<script");
  });
});

describe("streaming partials", () => {
  it("renders an unclosed fence as an open code block", () => {
    const out = html("Intro\n\n```python\nprint('hi')", true);
    expect(out).toContain("md-codeblock open");
    expect(out).toContain("print");
  });
  it("defers syntax highlighting only while an open code fence streams", () => {
    const fence = "```ts\nconst value = 42";
    expect(html(fence, true)).not.toContain("tok-k");
    expect(html(fence, false)).toContain("tok-k");
    expect(html(fence + "\n```", true)).toContain("tok-k");
  });
  it("keeps code named and focusable; tables wait for layout before adding a Tab stop", () => {
    const out = html("```ts\nconst value = 42\n```\n\n| Score | Region |\n|---:|---|\n| 1 | Earth |");
    expect(out).toContain('aria-label="TypeScript code" tabindex="0"');
    expect(out).toContain('<div class="md-table-wrap"><table');
    expect(out).not.toContain('aria-label="Scrollable table');
  });
  it("holds back an incomplete trailing table row", () => {
    const base = "| a | b |\n|---|---|\n| 1 | 2 |\n";
    const [t] = parseBlocks(base + "| 3 | ", { streaming: true });
    expect((t as any).rows).toHaveLength(1);
    const [t2] = parseBlocks(base + "| 3 | 4 |\n", { streaming: true });
    expect((t2 as any).rows).toHaveLength(2);
  });
  it("holds back a lone header/partial delimiter line instead of flashing a paragraph", () => {
    expect(parseBlocks("Intro\n\n| a | b |\n", { streaming: true }).map((b) => b.t)).toEqual(["p"]);
    expect(parseBlocks("Intro\n\n| a | b |\n|--", { streaming: true }).map((b) => b.t)).toEqual(["p"]);
    expect(parseBlocks("| a | b |\n|---|---|", { streaming: true }).map((b) => b.t)).toEqual(["table"]);
  });
  it("is stable: earlier blocks keep identical raw text as the tail grows", () => {
    const a = parseBlocks("# T\n\npara one\n\n```ts\nlet x", { streaming: true });
    const b = parseBlocks("# T\n\npara one\n\n```ts\nlet x = 1;\nlet y", { streaming: true });
    expect(a.slice(0, 2).map((x) => x.raw)).toEqual(b.slice(0, 2).map((x) => x.raw));
    expect(a[2]!.raw).not.toBe(b[2]!.raw);
  });
  it("never throws on arbitrary prefixes of a rich document", () => {
    const doc = "# H\n\n| a | b |\n|:-|-:|\n| `x|y` | **2** |\n\n> [!TIP]\n> hi\n\n- [ ] t\n  - n\n\n```js\nx\n```\n![i](https://a.b/c.png) [l](https://a.b)";
    for (let i = 0; i <= doc.length; i++) expect(() => html(doc.slice(0, i), true)).not.toThrow();
  });
});

describe("xss payload corpus", () => {
  const payloads = [
    "<img src=x onerror=alert(1)>", "<svg/onload=alert(1)>", "<iframe src=javascript:alert(1)>", "[x](javascript:alert(1))",
    "[x](JAVASCRIPT:alert(1))", "[x](&#106;avascript:alert(1))", "[x](data:text/html,<script>alert(1)</script>)", "![x](javascript:alert(1))",
    "`<script>alert(1)</script>`", "```\n</code></pre><script>alert(1)</script>\n```", "| a |\n|---|\n| <script>alert(1)</script> |",
    "> [!NOTE] <script>alert(1)</script>", "- <script>alert(1)</script>", "# <script>alert(1)</script>",
  ];
  it.each(payloads)("is inert: %s", (p) => {
    const out = html(p);
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/<iframe/i);
    expect(out).not.toMatch(/<svg[^>]*onload/i);
    expect(out).not.toMatch(/<[a-z][^>]*\son\w+=/i);
    expect(out).not.toMatch(/href="javascript:/i);
    expect(out).not.toMatch(/src="(?!https:)/i);
  });
});
