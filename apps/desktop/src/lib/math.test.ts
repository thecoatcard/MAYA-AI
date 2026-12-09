import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { chemDebug, formatChemistry } from "./chemistry.js";
import { _clearMathCache, loadKatex, renderMath } from "./katexLoader.js";
import { Markdown, parseBlocks, parseInline, splitRow } from "./markdown.js";
import { matchMath } from "./mathDelims.js";

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  const cjs = createRequire(import.meta.url)("react");
  return { ...cjs, default: cjs };
});

/** Compact view of parseInline output: text kept, math as `[tex]` / `[[tex]]` for display. */
const shape = (src: string): string => parseInline(src).map((n) => n.t === "math" ? (n.display ? `[[${n.v}]]` : `[${n.v}]`) : n.t === "text" ? n.v : n.t === "code" ? `\`${n.v}\`` : `<${n.t}>`).join("");

describe("math delimiters", () => {
  const cases: Array<[string, string, string]> = [
    ["inline dollars", "so $x^2$ here", "so [x^2] here"],
    ["inline parens", "so \\(a+b\\) here", "so [a+b] here"],
    ["display dollars inline", "see $$a=b$$ ok", "see [[a=b]] ok"],
    ["display brackets inline", "see \\[a=b\\] ok", "see [[a=b]] ok"],
    ["subscripts are not italics", "$x_1 + y_2$", "[x_1 + y_2]"],
    ["asterisks are not bold", "$a * b * c$", "[a * b * c]"],
    ["bare \\ce", "react \\ce{H2 + O2} now", "react [\\ce{H2 + O2}] now"],
    ["math next to punctuation", "($x$), then $y$.", "([x]), then [y]."],
    ["hyphen after", "the $n$-th term", "the [n]-th term"],
    ["escaped dollar", "pay \\$5 and \\$10", "pay $5 and $10"],
    ["parens in tex", "$(a+b)^2$", "[(a+b)^2]"],
    ["escaped dollar inside math", "$a \\$ b$", "[a \\$ b]"],
  ];
  it.each(cases)("%s", (_n, src, want) => expect(shape(src)).toBe(want));

  const negatives: Array<[string, string]> = [
    ["currency pair", "It costs $5 and $10 in total"],
    ["currency with commas", "Budget is $20,000 or $30,000."],
    ["currency to", "from $5 to $10"],
    ["lone dollar", "a $ b"],
    ["dollar space open", "$ x $"],
    ["digit only", "$5$"],
    ["digits and commas", "$1,000.50$"],
    ["closer before digit", "$a$5"],
    ["shell var pair", "use $HOME/$USER here"],
    ["shell vars", "echo $PATH and $HOME"],
    ["env var only", "$HOME$"],
    ["code span", "run `echo $x and $y` now"],
    ["US dollar glued", "US$5 and US$6"],
    ["unclosed", "the cost is $x and more"],
    ["unclosed paren", "a \\(b and c"],
    ["empty", "a $$ b"],
    ["blank line inside", "$a\n\nb$"],
  ];
  it.each(negatives)("does not treat as math: %s", (_n, src) => {
    expect(parseInline(src).some((n) => n.t === "math")).toBe(false);
  });

  it("matchMath returns spans with end offsets", () => {
    expect(matchMath("$ab$ rest", 0)).toEqual({ end: 4, tex: "ab", display: false });
    expect(matchMath("x $$ab$$", 2)).toEqual({ end: 8, tex: "ab", display: true });
    expect(matchMath("abc", 0)).toBeNull();
  });

  it("fenced latex/math/tex are display math blocks", () => {
    for (const lang of ["latex", "math", "tex"]) {
      expect(parseBlocks("```" + lang + "\n\\frac{a}{b}\n```")[0]).toMatchObject({ t: "math", tex: "\\frac{a}{b}", closed: true });
    }
    expect(parseBlocks("```ts\n$x$\n```")[0]).toMatchObject({ t: "code" });
  });

  it("parses multi-line display blocks and keeps surrounding text", () => {
    const b = parseBlocks("Before\n\n$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n\nAfter");
    expect(b.map((x) => x.t)).toEqual(["p", "math", "p"]);
    expect((b[1] as any).tex).toContain("\\begin{aligned}");
    expect(parseBlocks("\\[\nx^2\n\\]")[0]).toMatchObject({ t: "math", tex: "x^2", closed: true });
    expect(parseBlocks("$$x^2$$")[0]).toMatchObject({ t: "math", tex: "x^2" });
  });

  it("does not split table cells on pipes inside math", () => {
    expect(splitRow("| $|x|$ | b |")).toEqual(["$|x|$", "b"]);
    expect(splitRow("| $a \\| b$ | c |")).toEqual(["$a | b$", "c"]);
    expect(splitRow("| $5 | $6 |")).toEqual(["$5", "$6"]);
  });
});

describe("streaming math", () => {
  it("an unclosed $$ or \\[ block is pending while streaming, plain text when final", () => {
    for (const open of ["$$", "\\["]) {
      const src = `Intro\n\n${open}\n\\frac{a}{`;
      const live = parseBlocks(src, { streaming: true });
      expect(live[live.length - 1]).toMatchObject({ t: "math", closed: false });
      expect(parseBlocks(src, { streaming: false }).some((b) => b.t === "math")).toBe(false);
    }
  });
  it("pending renders a placeholder (no raw TeX, no throw) and closes into a real block", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "Text\n\n$$\n\\int_0^", streaming: true }));
    expect(html).toContain("md-math-pending");
    expect(html).not.toContain("\\int");
    const closed = parseBlocks("Text\n\n$$\n\\int_0^1 x\\,dx\n$$", { streaming: true });
    expect(closed[1]).toMatchObject({ t: "math", closed: true });
  });
  it("an already-closed block keeps the same source key as more text streams in", () => {
    const a = parseBlocks("$$a=b$$\n\nnext", { streaming: true });
    const b = parseBlocks("$$a=b$$\n\nnext paragraph more", { streaming: true });
    expect(a[0]!.raw).toBe(b[0]!.raw);
  });
  it("fenced latex still streaming is pending", () => {
    expect(parseBlocks("```latex\n\\frac{a", { streaming: true })[0]).toMatchObject({ t: "math", closed: false });
  });
});

describe("KaTeX rendering", () => {
  it("renders supported constructs, including mhchem, with MathML kept", async () => {
    await loadKatex();
    _clearMathCache();
    const samples: Array<[string, boolean]> = [
      ["\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}", true], ["\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}", true], ["\\begin{bmatrix}a&b\\end{bmatrix}", true],
      ["\\begin{cases}x&x\\ge0\\\\-x&x<0\\end{cases}", true], ["\\begin{aligned}a&=b\\\\c&=d\\end{aligned}", true],
      ["\\sum_{k=1}^n k", false], ["\\int_0^\\infty e^{-x}dx", true], ["\\lim_{x\\to0}\\frac{\\sin x}{x}", false],
      ["\\alpha\\beta\\Gamma\\Omega", false], ["\\text{kJ/mol}", false], ["x ≤ y ± z → ∞", false],
      ["\\ce{H2O}", false], ["\\ce{2H2 + O2 -> 2H2O}", false], ["\\ce{Fe^{3+}}", false], ["\\ce{N2 + 3H2 <=> 2NH3}", false], ["\\ce{NaCl (aq)}", false],
    ];
    for (const [tex, display] of samples) {
      const r = renderMath(tex, display);
      expect(r, tex).toMatchObject({ ok: true });
      expect((r as any).html, tex).toContain("katex");
      expect((r as any).html, tex).toContain("<math");
    }
  });
  it("invalid TeX yields an error result instead of throwing; trust:false blocks links", async () => {
    await loadKatex();
    for (const bad of ["\\frac{1}{", "\\badmacro{x}", "\\href{javascript:alert(1)}{x}", "\\includegraphics{x}"]) {
      const r = renderMath(bad, false);
      expect(r, bad).not.toBeNull();
      if (r!.ok) expect(r!.html, bad).not.toMatch(/<a\s|href=/);
    }
    expect(renderMath("\\frac{1}{", false)).toMatchObject({ ok: false });
    expect(renderMath("x".repeat(7000), false)).toMatchObject({ ok: false });
  });
  it("limits runaway macro expansion", async () => {
    await loadKatex();
    expect(renderMath("\\def\\a{\\a\\a}\\a", false)).toMatchObject({ ok: false });
  });
  it("memoizes by source", async () => {
    await loadKatex();
    expect(renderMath("a+b", false)).toBe(renderMath("a+b", false));
  });
  it("component falls back to the raw source (never blank) before KaTeX is ready / on error", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "Inline $\\frac{1}{$ here" }));
    expect(html).toContain("md-math-raw");
    expect(html).toContain("\\frac{1}{");
  });
});

const f = (s: string) => chemDebug(formatChemistry(s));
describe("formatChemistry", () => {
  const positives: Array<[string, string]> = [
    ["H2O", "H_{2}O"],
    ["CO2", "CO_{2}"],
    ["H2SO4", "H_{2}SO_{4}"],
    ["Ca(OH)2", "Ca(OH)_{2}"],
    ["C6H12O6", "C_{6}H_{12}O_{6}"],
    ["Fe2O3", "Fe_{2}O_{3}"],
    ["(NH4)2SO4", "(NH_{4})_{2}SO_{4}"],
    ["NH3 gas", "NH_{3} gas"],
    ["Water (H2O).", "Water (H_{2}O)."],
    ["H2O, CO2 and O2", "H_{2}O, CO_{2} and O_{2}"],
    ["SO4^2-", "SO_{4}^{2\u2212}"],
    ["Fe^3+", "Fe^{3+}"],
    ["Fe^{3+} ions", "Fe^{3+} ions"],
    ["NH4^+", "NH_{4}^{+}"],
    ["Na^+ and Cl^-", "Na^{+} and Cl^{\u2212}"],
    ["2H2 + O2 -> 2H2O", "2H_{2} + O_{2} \u2192 2H_{2}O"],
    ["N2 + 3H2 <=> 2NH3", "N_{2} + 3H_{2} \u21cc 2NH_{3}"],
    ["NaCl(aq) + AgNO3(aq)", "NaCl(aq) + AgNO_{3}(aq)"],
    ["CaCO3(s) -> CaO(s) + CO2(g)", "CaCO_{3}(s) \u2192 CaO(s) + CO_{2}(g)"],
    ["| H2O | liquid |", "| H_{2}O | liquid |"],
  ];
  it.each(positives)("formats %s", (src, want) => expect(f(src)).toBe(want));

  const untouched = [
    "NaCl", "HCl", "NaOH", "KCl", "the word Hello", "ABC", "CAT2", "Hey2", "UPPER2",
    "v2.0", "version 1.2.3", "H1", "H1B visa", "A4 paper", "B2", "C3", "S3 bucket", "K8s", "PS5", "I2C bus", "P2P", "B2B", "Y2K", "W3C",
    "#FF00AA", "#00FF00", "0xFF00", "file H2O.txt", "my_H2O_var", "snake_CO2_case", "H2_O", "see /usr/H2O/x", "http://example.com/H2O", "a-H2O",
    "CO2-based", "R2D2", "C3PO", "x -> y", "a <=> b", "3 -> 4", "Mt2", "Xx2", "In2", "Ca(Oz)2", "H0", "H02", "COVID19", "ES6", "MP3", "H.264", "2024-H2",
    "x^2-", "Fe3+", "SO42-", "Na+",
  ];
  it.each(untouched)("leaves %s unchanged", (src) => {
    expect(formatChemistry(src).every((s) => s.t === "text")).toBe(true);
    expect(formatChemistry(src).map((s) => s.v).join("")).toBe(src);
  });
  it("only converts arrows next to a detected formula", () => {
    expect(f("A -> B and H2O -> OH")).toContain("\u2192");
    expect(f("A -> B")).toBe("A -> B");
  });
  it("is stable on empty / odd input", () => {
    expect(formatChemistry("")).toEqual([{ t: "text", v: "" }]);
    expect(formatChemistry("(((")).toEqual([{ t: "text", v: "(((" }]);
    expect(formatChemistry("H2O ".repeat(2000)).length).toBeGreaterThan(0);
  });
  it("renders sub/sup in prose but never inside code or links", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "Mix H2SO4 with `H2SO4` and [H2SO4](https://example.com/H2SO4) and https://example.com/H2O" }));
    expect(html).toContain('<sub class="md-chem">2</sub>');
    expect(html.match(/<sub/g)!.length).toBe(2);
    expect(html).toContain('<code class="md-code">H2SO4</code>');
  });
});
