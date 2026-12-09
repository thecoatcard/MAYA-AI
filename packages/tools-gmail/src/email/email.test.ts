import { describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { renderCustom, renderEmail, renderProfessional, sanitizeHtml, sanitizeCss, htmlToText, markdownToText, blockSchema, BLOCK_TYPES, THEME_NAMES, MAX_HTML_BYTES, type EmailBlock, type LocalImage } from "./index.js";
import { parseMarkdown, blocksHtml, defaultMdStyle } from "./markdown.js";

const STYLED = ["table", "td", "th", "p", "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "pre", "code", "img", "a", "div", "strong", "em"];
/** Every content element must carry an inline style (no reliance on <style>). */
function assertInline(html: string) {
  // Outlook-only conditional comments are not rendered by other clients.
  const body = html.slice(html.indexOf("<body")).replace(/<!--\[if[\s\S]*?<!\[endif\]-->/g, "");
  for (const m of body.matchAll(/<([a-z0-9]+)\b([^>]*)>/g)) {
    if (!STYLED.includes(m[1])) continue;
    // <td> used purely as a wrapper inside conditional comments etc. still needs style
    expect(m[2], `<${m[1]}${m[2]}>`).toMatch(/style="/);
  }
}
function assertBasics(html: string) {
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/<link\b/i);
  expect(html).not.toMatch(/\son[a-z]+=/i);
  expect(html).not.toMatch(/javascript:/i);
  expect(html).toContain('name="color-scheme"');
  expect(html).toContain('name="viewport"');
  for (const m of html.matchAll(/\swidth="(\d+)"/g)) expect(+m[1]).toBeLessThanOrEqual(600);
  for (const m of html.slice(html.indexOf("<body")).matchAll(/max-width:(\d+)px/g)) expect(+m[1]).toBeLessThanOrEqual(600);
  assertInline(html);
}

const sampleMd = `# Title\n\nHello **bold** and *italic* and ~~gone~~ with [a link](https://example.com/a?b=1&c=2).\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted line\n\n| A | B |\n|---|--:|\n| 1 | 2 |\n\n\`inline\` and\n\n\`\`\`js\nconst x = "<b>";\n\`\`\`\n\n---\n\nEnd`;

describe("professional", () => {
  const r = renderProfessional({ subject: "Hi", preheader: "Preview me", body: sampleMd, senderName: "Ann", signature: "Eng\nCo" });
  it("is table-based, inline-styled, <= 600px and safe", () => {
    assertBasics(r.html!);
    expect(r.html).toContain('role="presentation"');
    expect(r.html).toContain("max-width:600px");
    expect(r.html).toContain("-apple-system");
    expect(r.html).toContain("@media (max-width:620px)"); // enhancement only
  });
  it("has a hidden preheader, accent bar and signature", () => {
    expect(r.html).toMatch(/display:none[^>]*>Preview me/);
    expect(r.html).toContain("Ann");
    expect(r.html).toContain("Eng");
  });
  it("renders markdown features", () => {
    const h = r.html!;
    expect(h).toContain("<strong");
    expect(h).toContain("<em");
    expect(h).toContain("line-through");
    expect(h).toContain('href="https://example.com/a?b=1&amp;c=2"');
    expect(h).toContain('rel="noopener noreferrer"');
    expect(h).toMatch(/<ul[\s\S]*<li[\s\S]*nested[\s\S]*<\/ul>/);
    expect(h).toMatch(/<ol[\s\S]*second/);
    expect(h).toContain("<blockquote");
    expect(h).toMatch(/<table[^>]*>\s*<thead>/);
    expect(h).toContain("&lt;b&gt;"); // code block content escaped
    expect(h).toContain("<pre");
  });
  it("has a plain-text alternative made from the same content", () => {
    expect(r.text).toContain("TITLE");
    expect(r.text).toContain("link (https://example.com/a?b=1&c=2)");
    expect(r.text).toContain("- one");
    expect(r.text).toContain("  - nested");
    expect(r.text).toContain("1. first");
    expect(r.text).toContain("> quoted line");
    expect(r.text).toMatch(/A +\| +B\n-+-\+-+/);
    expect(r.text).toContain("-- \nAnn\nEng\nCo");
    expect(r.text).not.toMatch(/<\/?(p|div|table|td|a|strong|ul|li)\b/);
  });
  it("escapes raw html and rejects unsafe markdown links", () => {
    const x = renderProfessional({ subject: "s", body: 'a <script>alert(1)</script> [x](javascript:alert(1)) [y](http://insecure.test) <img src=x onerror=alert(1)>' });
    expect(x.html).not.toMatch(/<script|<img|href="javascript|href="http:/i);
    expect(x.html).toContain("&lt;script&gt;");
    expect(x.text).toContain("javascript:alert(1)"); // shown as text, not linked
  });
  it("custom accent colour keeps readable button/text contrast", () => {
    const light = renderProfessional({ subject: "s", body: "x", accent: "#ffee00" });
    expect(light.html).toContain("#ffee00");
    expect(() => renderProfessional({ subject: "s", body: "x", accent: "red" })).toThrow(/accent/);
  });
  it("requires a body", () => expect(() => renderProfessional({ subject: "s", body: "  " })).toThrow(/body/));
});

describe("custom blocks", () => {
  const blocks: EmailBlock[] = [
    { type: "hero", title: "Big News", subtitle: "Sub", imageUrl: "https://img.example.com/h.png", alt: "hero" },
    { type: "heading", text: "Section", level: 2 },
    { type: "paragraph", text: "Para **x**" },
    { type: "button", label: "Go", url: "https://example.com/go", align: "center" },
    { type: "list", items: ["a", "b **c**"], ordered: true },
    { type: "columns", columns: [{ title: "L", text: "left" }, { title: "R", text: "right" }] },
    { type: "card", title: "Card", text: "body", accent: true, buttonLabel: "More", buttonUrl: "https://example.com/more", imageUrl: "https://img.example.com/c.jpg", alt: "c" },
    { type: "divider" },
    { type: "quote", text: "wise words", cite: "Someone" },
    { type: "image", url: "https://img.example.com/i.png", alt: "pic", width: 300 },
    { type: "footer", text: "Fine print", links: [{ label: "Unsub", url: "https://example.com/u" }, { label: "Mail", url: "mailto:a@b.co" }] },
  ];
  for (const theme of THEME_NAMES) {
    it(`renders every block with theme ${theme}`, () => {
      const r = renderCustom({ subject: "S", theme, preheader: "pre", blocks });
      assertBasics(r.html!);
      for (const s of ["Big News", "Sub", "Section", "Para", ">Go<", ">a<", "left", "right", "Card", ">More<", "wise words", "Someone", 'alt="pic"', "Fine print", "Unsub"]) expect(r.html).toContain(s);
      expect(r.html).toContain('width="300"');
      expect(r.html).toMatch(/bgcolor="#[0-9a-f]{6}"/);
      expect(r.text).toContain("BIG NEWS");
      expect(r.text).toContain("Go: https://example.com/go");
      expect(r.text).toContain("1. a");
      expect(r.text).toContain("[pic]");
      expect(r.text).toContain("Unsub: https://example.com/u");
      expect(r.text).toContain("Mail: a@b.co");
    });
  }
  it("covers every declared block type", () => {
    expect(new Set(blocks.map((b) => b.type))).toEqual(new Set(BLOCK_TYPES));
    for (const b of blocks) expect(blockSchema.safeParse(b).success).toBe(true);
  });
  it("bulletproof button is table-based, not VML", () => {
    const r = renderCustom({ subject: "S", blocks: [{ type: "button", label: "Go", url: "https://example.com" }] });
    expect(r.html).toMatch(/<td[^>]*bgcolor="#[0-9a-f]{6}"[^>]*><a [^>]*display:inline-block;padding:14px 28px/);
    expect(r.html).not.toMatch(/v:roundrect|<v:/i);
  });
  it("themes keep >= 4.5:1 contrast between button text and background", () => {
    const lum = (h: string) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    for (const theme of THEME_NAMES) {
      const r = renderCustom({ subject: "S", theme, blocks: [{ type: "button", label: "Go", url: "https://example.com" }] });
      const bg = /bgcolor="(#[0-9a-f]{6})"[^>]*><a [^>]*color:(#[0-9a-f]{6})/.exec(r.html!)!;
      const [a, b] = [lum(bg[1]), lum(bg[2])].sort((x, y) => y - x);
      expect((a + 0.05) / (b + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("validates blocks with helpful errors", () => {
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "button", label: "x" }] })).toThrow(/blocks\[0\] \(button\).*url/);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "button", label: "x", url: "javascript:alert(1)" }] })).toThrow(/https/);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "image", url: "https://a.b/c.png" }] })).toThrow(/alt/);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "image", url: "data:image/png;base64,AAAA", alt: "x" }] })).toThrow(/https/);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "image", url: "http://a.b/c.png", alt: "x" }] })).toThrow(/https/);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "columns", columns: [{ text: "one" }] }] })).toThrow(/2/);
    expect(() => renderCustom({ subject: "S", theme: "neon", blocks: [{ type: "divider" }] })).toThrow(/Unknown theme/);
    expect(() => renderCustom({ subject: "S" })).toThrow(/blocks/);
  });
  it("local images become cid references and are returned for attachment", () => {
    const li: LocalImage = { cid: "img-abc@coatcard", filename: "p.png", contentType: "image/png", content: Buffer.from("x") };
    const r = renderCustom({ subject: "S", images: new Map([["pics/p.png", li]]), blocks: [{ type: "image", imagePath: "pics/p.png", alt: "local" }], html: '<p>hi</p><img src="pics/p.png" alt="again">' });
    expect(r.html).toContain("cid:img-abc@coatcard");
    expect(r.inline).toEqual([li]);
    expect(() => renderCustom({ subject: "S", blocks: [{ type: "image", imagePath: "nope.png", alt: "x" }] })).toThrow(/not loaded/);
  });
  it("html escape hatch is sanitised, styled inline, and reported", () => {
    const r = renderCustom({ subject: "S", html: '<h2>Hi</h2><p onclick="x()">t <a href="https://ok.example">ok</a></p><script>alert(1)</script>' });
    assertBasics(r.html!);
    expect(r.html).toContain("Hi");
    expect(r.html).not.toContain("alert(1)");
    expect(r.warnings.join(" ")).toMatch(/script/);
    expect(r.text).toContain("ok (https://ok.example)");
  });
  it("warns when the HTML nears Gmail's clipping limit", () => {
    const r = renderCustom({ subject: "S", blocks: Array.from({ length: 10 }, () => ({ type: "paragraph" as const, text: "lorem ipsum ".repeat(1000) })) });
    expect(r.warnings.join(" ")).toMatch(/Gmail clips/);
  });
});

describe("sanitizer", () => {
  const bad = [
    "<script>alert(1)</script>", '<img src=x onerror="alert(1)">', '<a href="javascript:alert(1)">x</a>', '<a href="JaVaScRiPt:alert(1)">x</a>',
    '<a href="  javascript:alert(1)">x</a>', '<a href="java\tscript:alert(1)">x</a>', '<a href="&#106;avascript:alert(1)">x</a>', '<a href="javascript&colon;alert(1)">x</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', '<a href="vbscript:msgbox(1)">x</a>', '<iframe src="https://evil.example"></iframe>', '<object data="x.swf"></object>',
    '<embed src="x.swf">', '<form action="https://evil.example"><input name="pw"><button>go</button></form>', '<link rel="stylesheet" href="https://evil.example/x.css">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">', '<base href="https://evil.example/">', "<style>@import url(https://evil.example/x.css);</style>",
    '<p style="background:url(https://evil.example/x.png)">x</p>', '<p style="width:expression(alert(1))">x</p>', '<p style="behavior:url(x.htc)">x</p>', '<p style="position:fixed;top:0;left:0">x</p>',
    '<svg onload="alert(1)"><circle/></svg>', '<math><mi xlink:href="javascript:alert(1)">x</mi></math>', '<img src="data:image/png;base64,AAAA">', '<img src="javascript:alert(1)">',
    '<div onmouseover="alert(1)">x</div>', '<<script>alert(1)//<</script>', '<scr<script>ipt>alert(1)</scr</script>ipt>', '<a href="https://ok.example" onclick="x()">x</a>',
    '<input type="image" src="x" onerror="alert(1)">', '<textarea><script>alert(1)</script></textarea>', '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
    '<video src="x" onerror="alert(1)"></video>', '<img src="http://tracker.example/pixel.gif">', '<img src="//tracker.example/p.gif">', '<a href="//evil.example">x</a>', '<a href="/relative">x</a>',
    '<img src="https://t.example/p.gif" width="1" height="1">', '<img src="https://t.example/p.gif" style="width:1px;height:1px">', '<td background="javascript:alert(1)">x</td>', '<!--[if mso]><script>alert(1)</script><![endif]-->',
  ];
  const dangerous = /<script|<iframe|<object|<embed|<form|<input|<link|<meta|<base|<style|<svg|<math|<video|<textarea|\son\w+=|javascript:|vbscript:|data:|expression\(|url\(|@import|behavior|position:|href="http:|src="http:|href="\/|src="\/\//i;
  it.each(bad.map((p, i) => [i, p] as const))("neutralises payload #%i", (_i, p) => {
    const out = sanitizeHtml(p).html;
    expect(out, p).not.toMatch(dangerous);
    // output is re-serialised: balanced and only allowlisted tags
    for (const m of out.matchAll(/<\/?([a-z0-9]+)/g)) expect(["a", "b", "blockquote", "br", "caption", "code", "col", "colgroup", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "li", "ol", "p", "pre", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul", "center"]).toContain(m[1]);
  });
  it("has a corpus of at least 20 payloads", () => expect(bad.length).toBeGreaterThanOrEqual(20));
  it("keeps allowed markup and adds link safety", () => {
    const r = sanitizeHtml('<p style="color:#123456;margin:0">Hi <b>x</b> <a href="https://ok.example/p?q=1&amp;r=2" target="_self">link</a> <a href="mailto:a@b.co">m</a> <a href="tel:+15551234">t</a></p>');
    expect(r.html).toContain('style="color:#123456;margin:0"');
    expect(r.html).toContain('href="https://ok.example/p?q=1&amp;r=2" target="_blank" rel="noopener noreferrer"');
    expect(r.html).toContain('href="mailto:a@b.co"');
    expect(r.html).toContain('href="tel:+15551234"');
  });
  it("drops tracking pixels, external css and unsafe images but keeps real https images", () => {
    const r = sanitizeHtml('<img src="https://t.example/p.gif" width="1" height="1"><img src="https://img.example/a.png" alt="A" width="800"><link rel="stylesheet" href="https://x.example/a.css">');
    expect(r.html).not.toContain("p.gif");
    expect(r.html).toContain('src="https://img.example/a.png"');
    expect(r.html).toContain('width="600"'); // clamped
    expect(r.removed).toContain("tracking-pixel");
  });
  it("clamps css widths, rejects non-allowlisted properties", () => {
    expect(sanitizeCss("width:900px;position:absolute;color:red;display:none")).toBe("width:600px;color:red");
  });
  it("rejects fragments over the size limit", () => {
    expect(() => sanitizeHtml("<p>" + "a".repeat(MAX_HTML_BYTES) + "</p>")).toThrow(/larger than/);
  });
  it("balances unclosed and stray tags", () => {
    expect(sanitizeHtml("<p><b>open</i></p></div>text").html).toBe("<p><b>open</b></p>text");
  });
  it("htmlToText renders links, lists and tables", () => {
    const t = htmlToText(sanitizeHtml('<h2>T</h2><ul><li>a</li><li>b</li></ul><table><tr><td>x</td><td>y</td></tr></table><p>see <a href="https://e.example">here</a><br>next</p>').html);
    expect(t).toContain("- a\n- b");
    expect(t).toContain("x | y");
    expect(t).toContain("see here (https://e.example)\nnext");
  });
});

describe("markdown / text", () => {
  it("escapes html in text and attributes", () => {
    const h = blocksHtml(parseMarkdown('<b>x</b> & "q" [t"><img src=x onerror=1](https://a.example/"x)'), defaultMdStyle());
    expect(h).not.toMatch(/<b>|<img/);
    expect(h).toContain("&lt;b&gt;");
    expect(h).toContain("&amp;");
  });
  it("ordered lists keep start number; snake_case is not italic; single newlines are line breaks", () => {
    const h = blocksHtml(parseMarkdown("3. c\n4. d\n\nsnake_case_name\nline two"), defaultMdStyle());
    expect(h).toContain('start="3"');
    expect(h).not.toContain("<em");
    expect(h).toContain("<br>");
  });
  it("aligns tables as text", () => {
    expect(markdownToText("| Name | Qty |\n|:--|--:|\n| apple | 3 |\n| kiwi | 12 |")).toBe("Name  | Qty\n------+----\napple |   3\nkiwi  |  12");
  });
  it("bare https URLs are linked, trailing punctuation excluded", () => {
    const h = blocksHtml(parseMarkdown("see https://example.com/x."), defaultMdStyle());
    expect(h).toContain('href="https://example.com/x"');
  });
});

describe("unicode, rtl, headers and MIME", () => {
  const body = "مرحبا بالعالم 🎉\n\nשלום עולם — “quotes” ✓ 日本語 e\u0301";
  it("keeps unicode/emoji/rtl intact and sets dir=auto", () => {
    const r = renderProfessional({ subject: "ünï 🎉", body });
    expect(r.html).toContain("مرحبا بالعالم 🎉");
    expect(r.html).toContain("日本語");
    expect(r.html).toContain('dir="auto"');
    expect(r.html).toContain('<meta charset="utf-8">');
    expect(r.text).toContain("שלום עולם");
  });
  it("strips CR/LF from the subject (header injection) and encodes it", async () => {
    const r = renderProfessional({ subject: "Hi\r\nBcc: evil@example.com 🎉", body: "x" });
    expect(r.subject).toBe("Hi Bcc: evil@example.com 🎉");
    const raw = await new MailComposer({ from: "a@b.co", to: "c@d.co", subject: r.subject, text: r.text, html: r.html }).compile().build();
    expect(raw.toString()).not.toMatch(/^Bcc:/m);
    expect((await simpleParser(raw)).subject).toBe("Hi Bcc: evil@example.com 🎉");
  });
  it("golden: valid multipart/alternative with text and html parts that round-trip", async () => {
    const r = renderEmail({ format: "professional", subject: "Grüße 🎉", body, senderName: "Zoë" });
    const raw = await new MailComposer({ from: "me@example.com", to: "you@example.com", subject: r.subject, text: r.text, html: r.html }).compile().build();
    const src = raw.toString();
    expect(src).toMatch(/Content-Type: multipart\/alternative/i);
    expect(src).toMatch(/Content-Type: text\/plain/i);
    expect(src).toMatch(/Content-Type: text\/html/i);
    const p = await simpleParser(raw);
    expect(p.subject).toBe("Grüße 🎉");
    expect(p.text).toContain("مرحبا بالعالم 🎉");
    expect(String(p.html)).toContain("Zoë");
    expect(String(p.html)).toContain("<table");
  });
  it("golden: inline cid image becomes multipart/related with the attachment", async () => {
    const li: LocalImage = { cid: "img-1@coatcard", filename: "logo.png", contentType: "image/png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) };
    const r = renderCustom({ subject: "S", images: new Map([["logo.png", li]]), blocks: [{ type: "image", imagePath: "logo.png", alt: "logo" }] });
    const raw = await new MailComposer({ from: "a@b.co", to: "c@d.co", subject: r.subject, text: r.text, html: r.html, attachments: [{ filename: li.filename, content: li.content, contentType: li.contentType, cid: li.cid, contentDisposition: "inline" }] }).compile().build();
    expect(raw.toString()).toMatch(/multipart\/related/i);
    const p = await simpleParser(raw);
    expect(p.attachments[0].cid).toBe("img-1@coatcard");
    expect(raw.toString()).toContain("cid:img-1@coatcard");
  });
  it("plain format leaves the body untouched and produces no html", () => {
    const r = renderEmail({ subject: "s", body: "line1\n\n*not markdown*" });
    expect(r.html).toBeUndefined();
    expect(r.text).toBe("line1\n\n*not markdown*");
  });
});
