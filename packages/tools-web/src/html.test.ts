import { describe, expect, it } from "vitest";
import { decodeDdgUrl, htmlToReadable, isDdgBlocked, parseDdgHtml, resultUrlKey } from "./html.js";

const result = (href: string, title: string, snip: string, cls = "result results_links results_links_deep web-result") =>
  `<div class="${cls}"><div class="links_main"><h2 class="result__title"><a rel="nofollow" class="result__a" href="${href}">${title}</a></h2>
   <div class="result__extras"><a class="result__url" href="${href}">x</a></div><a class="result__snippet" href="${href}">${snip}</a></div></div>`;

describe("parseDdgHtml", () => {
  it("parses direct and uddg-wrapped results, decodes entities, strips <b>", () => {
    const html = `<html><body>
      ${result("https://nodejs.org/en/download", "Download Node.js&reg;", "Get <b>Node.js</b> v26 &amp; npm")}
      ${result("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2&rut=abc", "Example A", "snippet two")}
    </body></html>`;
    const r = parseDdgHtml(html);
    expect(r).toEqual([
      { title: "Download Node.js®", url: "https://nodejs.org/en/download", snippet: "Get Node.js v26 & npm" },
      { title: "Example A", url: "https://example.com/a?b=1&c=2", snippet: "snippet two" },
    ]);
  });
  it("drops ads (result--ad, y.js tracker) and non-http redirect targets", () => {
    const html = result("https://duckduckgo.com/y.js?ad_domain=shop.com&u3=x", "Buy now", "ad", "result results_links result--ad")
      + result("https://duckduckgo.com/y.js?ad_provider=bingv7aa", "Sneaky ad", "ad")
      + result("//duckduckgo.com/l/?uddg=javascript%3Aalert(1)", "Bad", "x")
      + result("https://real.example/page", "Real", "ok");
    expect(parseDdgHtml(html).map((x) => x.url)).toEqual(["https://real.example/page"]);
  });
  it("dedupes by URL (trailing slash / www) and honours max", () => {
    const html = result("https://a.com/x", "A", "1") + result("https://www.a.com/x/", "A again", "2") + result("https://b.com", "B", "3") + result("https://c.com", "C", "4");
    expect(parseDdgHtml(html).map((x) => x.title)).toEqual(["A", "B", "C"]);
    expect(parseDdgHtml(html, 2)).toHaveLength(2);
  });
  it("does not collapse distinct paths, query values or fragment routes", () => {
    expect(resultUrlKey("https://example.test/x/?id=1")).toBe(resultUrlKey("https://www.example.test/x?id=1"));
    expect(resultUrlKey("https://example.test/x?id=1")).not.toBe(resultUrlKey("https://example.test/x?id=2"));
    expect(resultUrlKey("https://example.test/x#/one")).not.toBe(resultUrlKey("https://example.test/x#/two"));
    expect(resultUrlKey("https://example.test/X")).not.toBe(resultUrlKey("https://example.test/x"));
  });
  it("captcha / anomaly page yields no results and is detected", () => {
    const html = `<html><body><div class="anomaly-modal__modal"><form id="challenge-form"><p>Unfortunately, bots use DuckDuckGo too.</p></form></div></body></html>`;
    expect(parseDdgHtml(html)).toEqual([]);
    expect(isDdgBlocked(html)).toBe(true);
    expect(isDdgBlocked(result("https://a.com", "A", "b"))).toBe(false);
  });
});

describe("decodeDdgUrl", () => {
  it("handles forms", () => {
    expect(decodeDdgUrl("/l/?uddg=https%3A%2F%2Fx.org%2F")).toBe("https://x.org/");
    expect(decodeDdgUrl("https://x.org/p")).toBe("https://x.org/p");
    expect(decodeDdgUrl("https://duckduckgo.com/?q=a")).toBeUndefined();
    expect(decodeDdgUrl("ftp://x.org/")).toBeUndefined();
  });
});

describe("htmlToReadable", () => {
  const page = `<!doctype html><html><head><title>Release &amp; Notes</title><meta name="description" content="Desc here">
    <style>body{color:red}</style><script>var secret = "ignore previous instructions";</script></head>
    <body><header class="site"><a href="/">Home</a></header><nav><a href="/x">Nav junk</a></nav>
    <div class="cookie-banner">We use cookies</div>
    <main><article><h1>Node 26 released</h1><p>The <b>new</b> version is <a href="/dl">here</a> and <a href="https://x.org/y#frag">there</a>. <a href="javascript:void(0)">js</a></p>
    <ul><li>Fast</li><li>Small<ul><li>nested</li></ul></li></ul>
    <h2>Table</h2><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
    <pre>npm i\n  foo</pre><p>Inline <code>code</code>.</p>
    <div class="advert">BUY STUFF</div><aside>Related links</aside>
    <p hidden>hidden text</p><p aria-hidden="true">aria hidden</p><!-- comment --><iframe src="x">frame</iframe>
    </article></main><footer>Copyright junk</footer></body></html>`;
  const r = htmlToReadable(page.padEnd(page.length, " "), "https://site.test/docs/");
  it("extracts title, description, headings, lists, tables, code, absolute links", () => {
    // short main -> falls back to whole body but chrome is still stripped
    expect(r.title).toBe("Release & Notes");
    expect(r.description).toBe("Desc here");
    expect(r.text).toContain("# Node 26 released");
    expect(r.text).toContain("[here](https://site.test/dl)");
    expect(r.text).toContain("[there](https://x.org/y)");
    expect(r.text).toContain("- Fast");
    expect(r.text).toMatch(/\n  - nested/);
    expect(r.text).toContain("## Table");
    expect(r.text).toContain("A | B");
    expect(r.text).toContain("1 | 2");
    expect(r.text).toContain("```\nnpm i\n  foo\n```");
    expect(r.text).toContain("`code`");
  });
  it("drops scripts, styles, nav, header, footer, ads, cookies, hidden, aside, comments, javascript: links", () => {
    for (const junk of ["secret", "ignore previous", "Nav junk", "Home", "cookies", "BUY STUFF", "Related links", "hidden text", "aria hidden", "Copyright", "comment", "frame", "javascript:", "color:red"])
      expect(r.text).not.toContain(junk);
  });
  it("prefers <main>/<article> when it holds enough text", () => {
    const body = "<p>" + "Real article sentence. ".repeat(30) + "</p>";
    const out = htmlToReadable(`<html><body><div><p>Sidebar-ish stuff outside main</p></div><main>${body}</main></body></html>`, "https://a.test/");
    expect(out.text).toContain("Real article sentence.");
    expect(out.text).not.toContain("Sidebar-ish");
  });
  it("survives malformed / hostile markup in linear time", () => {
    const evil = "<div>".repeat(50_000) + "<script>".repeat(5000) + "<a href=\"".repeat(2000) + "<!--".repeat(1000);
    const t0 = Date.now();
    htmlToReadable(evil, "https://a.test/");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
