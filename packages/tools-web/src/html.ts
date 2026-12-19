// Small, dependency-free, linear-time HTML tokenizer + two consumers: DuckDuckGo result parsing and readable-text extraction.

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·", laquo: "«", raquo: "»",
  euro: "€", pound: "£", yen: "¥", cent: "¢", deg: "°", times: "×", rarr: "→", larr: "←", check: "✓",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,9});/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1]!.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export type Tok =
  | { t: "text"; text: string }
  | { t: "open"; name: string; attrs: Record<string, string>; self: boolean }
  | { t: "close"; name: string };

const RAW = new Set(["script", "style", "noscript", "template", "iframe", "textarea", "svg", "canvas", "object", "embed"]);
const isLetter = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isNameChar = (c: string) => isLetter(c) || (c >= "0" && c <= "9") || c === "-" || c === ":" || c === "_";
const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

/** Calls `cb` for each token. Returning `false` from cb stops. Raw-text elements are skipped entirely (no tokens for their content). */
export function tokenize(html: string, cb: (t: Tok) => boolean | void): void {
  const lower = html.toLowerCase();
  const n = html.length;
  let i = 0;
  const emitText = (a: number, b: number) => (b > a ? cb({ t: "text", text: html.slice(a, b) }) : undefined);
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { emitText(i, n); return; }
    if (emitText(i, lt) === false) return;
    i = lt;
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i + 4); i = e < 0 ? n : e + 3; continue; }
    const c1 = html[i + 1] ?? "";
    if (c1 === "!" || c1 === "?") { const e = html.indexOf(">", i); i = e < 0 ? n : e + 1; continue; }
    if (c1 === "/" && isLetter(html[i + 2] ?? "")) {
      let j = i + 2; while (j < n && isNameChar(html[j]!)) j++;
      const name = lower.slice(i + 2, j);
      const e = html.indexOf(">", j); i = e < 0 ? n : e + 1;
      if (cb({ t: "close", name }) === false) return;
      continue;
    }
    if (!isLetter(c1)) { if (cb({ t: "text", text: "<" }) === false) return; i++; continue; }
    // open tag
    let j = i + 1; while (j < n && isNameChar(html[j]!)) j++;
    const name = lower.slice(i + 1, j);
    const attrs: Record<string, string> = {};
    let self = false;
    for (let guard = 0; j < n && guard < 200; guard++) {
      while (j < n && isSpace(html[j]!)) j++;
      const ch = html[j];
      if (ch === undefined) break;
      if (ch === ">") { j++; break; }
      if (ch === "/") { if (html[j + 1] === ">") { self = true; j += 2; break; } j++; continue; }
      let k = j; while (k < n && !isSpace(html[k]!) && html[k] !== "=" && html[k] !== ">" && html[k] !== "/") k++;
      if (k === j) { j++; continue; }
      const an = lower.slice(j, k);
      j = k; while (j < n && isSpace(html[j]!)) j++;
      let val = "";
      if (html[j] === "=") {
        j++; while (j < n && isSpace(html[j]!)) j++;
        const q = html[j];
        if (q === '"' || q === "'") { const e = html.indexOf(q, j + 1); val = html.slice(j + 1, e < 0 ? n : e); j = e < 0 ? n : e + 1; }
        else { let e = j; while (e < n && !isSpace(html[e]!) && html[e] !== ">") e++; val = html.slice(j, e); j = e; }
      }
      if (!(an in attrs)) attrs[an] = decodeEntities(val);
    }
    i = j;
    if (RAW.has(name)) {
      const e = lower.indexOf(`</${name}`, i);
      if (e < 0) { i = n; } else { const g = html.indexOf(">", e); i = g < 0 ? n : g + 1; }
      if (!self && name !== "svg") continue;
      continue;
    }
    if (name === "title") { // RCDATA: capture as one text token between tags
      const e = lower.indexOf("</title", i);
      const end = e < 0 ? n : e;
      if (cb({ t: "open", name, attrs, self: false }) === false) return;
      if (end > i && cb({ t: "text", text: html.slice(i, Math.min(end, i + 2000)) }) === false) return;
      if (cb({ t: "close", name }) === false) return;
      if (e < 0) return;
      const g = html.indexOf(">", e); i = g < 0 ? n : g + 1;
      continue;
    }
    if (cb({ t: "open", name, attrs, self }) === false) return;
  }
}

// ---- DuckDuckGo HTML results ----------------------------------------------

export interface RawResult { title: string; url: string; snippet: string; date?: string; source?: string }

const clean = (s: string) => decodeEntities(s).replace(/\s+/g, " ").trim();

/** Decode DuckDuckGo's /l/?uddg=<encoded> redirect wrapper (or protocol-relative/relative forms) into the real http(s) URL. */
export function decodeDdgUrl(href: string): string | undefined {
  let u: URL;
  try { u = new URL(href.startsWith("//") ? "https:" + href : href, "https://duckduckgo.com/"); } catch { return undefined; }
  if (/(^|\.)duckduckgo\.com$/i.test(u.hostname)) {
    if (u.pathname.startsWith("/y.js") || u.searchParams.has("ad_domain") || u.searchParams.has("ad_provider")) return undefined; // ad click-tracker
    const t = u.searchParams.get("uddg");
    if (!t) return undefined;
    try { u = new URL(t); } catch { return undefined; }
  }
  return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : undefined;
}

export function isDdgBlocked(html: string): boolean {
  return /anomaly-modal|anomaly\.js|unfortunately,? bots use duckduckgo|challenge-form|g-recaptcha|confirm this search was made by a human/i.test(html);
}

/** Canonical key for deduplication only; the returned result keeps its original URL. */
export function resultUrlKey(raw: string): string {
  try {
    const u = new URL(raw);
    for (const name of [...u.searchParams.keys()]) {
      if (/^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid)$/i.test(name)) u.searchParams.delete(name);
    }
    // Keep path case, meaningful query values/order, port, and fragment-based routes.
    // Search providers may repeat a directory-style path with one terminal
    // slash. Canonicalize the result key only; keep the returned URL exact.
    const path = u.pathname.replace(/([^/])\/$/, "$1").replace(/^\/$/, "");
    const route = /^#(?:!|\/)/.test(u.hash) ? u.hash : "";
    return `${u.hostname.replace(/^www\./i, "")}${u.port ? `:${u.port}` : ""}${path}${u.search}${route}`;
  } catch { return raw; }
}

/** Parse the html.duckduckgo.com result page. Ads are dropped, redirect URLs decoded, duplicates removed. */
export function parseDdgHtml(html: string, max = 50): RawResult[] {
  const out: RawResult[] = [];
  const seen = new Set<string>();
  let cur: { ad: boolean; title: string; href: string; snippet: string } | undefined;
  let mode: "title" | "snippet" | undefined; let modeName = "";
  const flush = () => {
    if (cur && !cur.ad && cur.href && cur.title) {
      const url = decodeDdgUrl(cur.href);
      const key = url ? resultUrlKey(url) : "";
      if (url && !seen.has(key)) { seen.add(key); out.push({ title: clean(cur.title), url, snippet: clean(cur.snippet) }); }
    }
    cur = undefined;
  };
  tokenize(html, (t) => {
    if (out.length >= max) return false;
    if (t.t === "open") {
      const cls = (t.attrs.class ?? "").split(/\s+/);
      if (cls.includes("result") || cls.includes("result-sponsored")) { flush(); mode = undefined; cur = { ad: cls.some((c) => /^result--ad|^result-sponsored|ad$/.test(c) && c !== "results_links"), title: "", href: "", snippet: "" }; return; }
      if (!cur) return;
      if (t.name === "a" && cls.includes("result__a") && !cur.href) { cur.href = t.attrs.href ?? ""; mode = "title"; modeName = "a"; return; }
      if (cls.includes("result__snippet") || cls.includes("result-snippet")) { mode = "snippet"; modeName = t.name; return; }
    } else if (t.t === "close") {
      if (mode && t.name === modeName) mode = undefined;
    } else if (cur && mode) {
      cur[mode] += t.text;
    }
  });
  flush();
  return out;
}

// ---- Readable-text extraction ---------------------------------------------

export interface Readable { title: string; description: string; text: string }

const SKIP_TAGS = new Set(["nav", "footer", "aside", "form", "button", "select", "option", "dialog", "menu", "picture", "audio", "video", "map", "datalist", "label"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const JUNK_CLASS = /(^|[\s_-])(ad|ads|advert|advertisement|adsbygoogle|sponsored|cookie|cookies|consent|gdpr|newsletter|subscribe|popup|modal|sidebar|breadcrumbs?|social|share|sharing|related|comments?|promo|skip-link|sr-only|visually-hidden)([\s_-]|$)/i;
const JUNK_ROLE = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog", "menu", "menubar"]);

function isJunk(name: string, attrs: Record<string, string>, inMain: boolean): boolean {
  if (SKIP_TAGS.has(name)) return true;
  if (name === "header" && !inMain) return true;
  if ("hidden" in attrs || attrs["aria-hidden"] === "true") return true;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style ?? "")) return true;
  if (attrs.role && JUNK_ROLE.has(attrs.role.toLowerCase())) return true;
  if (name === "html" || name === "body" || name === "main" || name === "article") return false;
  return JUNK_CLASS.test(`${attrs.class ?? ""} ${attrs.id ?? ""}`);
}

const BLOCK = new Set(["p", "div", "section", "article", "main", "ul", "ol", "table", "tr", "figure", "figcaption", "details", "summary", "dl", "dt", "dd", "address", "header", "hgroup", "thead", "tbody", "tfoot", "body", "html", "fieldset"]);

function absUrl(href: string, base: string): string | undefined {
  const h = href.trim();
  if (!h || h.startsWith("#") || /^(javascript|mailto|tel|data|blob):/i.test(h)) return undefined;
  try { const u = new URL(h, base); if (u.protocol !== "http:" && u.protocol !== "https:") return undefined; u.hash = ""; const s = u.toString(); return s.length > 400 ? undefined : s; } catch { return undefined; }
}

function render(html: string, base: string, mainOnly: boolean): { title: string; description: string; text: string } {
  const out: string[] = [];
  let title = "", description = "", ogTitle = "";
  let inTitle = false;
  let skip: { name: string; depth: number } | undefined;
  let mainDepth = 0;
  let pre = 0;
  let liDepth = 0;
  const listStack: Array<{ ordered: boolean; n: number }> = [];
  let link: { idx: number; href: string; text: string } | undefined;
  let quote = 0;
  let cellIdx = 0;
  const nl = (k = 1) => { out.push("\n".repeat(k)); };
  tokenize(html, (t) => {
    if (t.t === "open") {
      const { name, attrs } = t;
      if (skip) { if (name === skip.name && !t.self && !VOID.has(name)) skip.depth++; return; }
      if (name === "meta") {
        const key = (attrs.name ?? attrs.property ?? "").toLowerCase();
        if (key === "description" || key === "og:description") description ||= clean(attrs.content ?? "");
        if (key === "og:title") ogTitle ||= clean(attrs.content ?? "");
        return;
      }
      if (name === "title") { inTitle = true; return; }
      if (isJunk(name, attrs, mainDepth > 0)) { if (!VOID.has(name) && !t.self) skip = { name, depth: 1 }; return; }
      if (name === "main" || name === "article") mainDepth++;
      if (mainOnly && mainDepth === 0) return;
      if (/^h[1-6]$/.test(name)) { nl(2); out.push("#".repeat(Number(name[1])) + " "); return; }
      if (name === "br") { nl(); return; }
      if (name === "hr") { nl(2); return; }
      if (name === "ul" || name === "ol") { listStack.push({ ordered: name === "ol", n: 0 }); nl(); return; }
      if (name === "li") { liDepth++; const l = listStack[listStack.length - 1]; if (l) l.n++; nl(); out.push("  ".repeat(Math.max(0, listStack.length - 1)) + (l?.ordered ? `${l.n}. ` : "- ")); return; }
      if (name === "pre") { pre++; nl(2); out.push("```\n"); return; }
      if (name === "code" && !pre) { out.push("`"); return; }
      if (name === "blockquote") { quote++; nl(2); out.push("> "); return; }
      if (name === "tr") { cellIdx = 0; nl(); return; }
      if (name === "td" || name === "th") { if (cellIdx++ > 0) out.push(" | "); return; }
      if (name === "a") { const href = absUrl(attrs.href ?? "", base); if (href && !link) { link = { idx: out.length, href, text: "" }; out.push("["); } return; }
      if (BLOCK.has(name)) nl(2);
    } else if (t.t === "close") {
      const { name } = t;
      if (skip) { if (name === skip.name && --skip.depth === 0) skip = undefined; return; }
      if (name === "title") { inTitle = false; return; }
      if (name === "main" || name === "article") { mainDepth = Math.max(0, mainDepth - 1); nl(2); return; }
      if (mainOnly && mainDepth === 0) return;
      if (/^h[1-6]$/.test(name)) { nl(2); return; }
      if (name === "ul" || name === "ol") { listStack.pop(); nl(); return; }
      if (name === "li") { liDepth = Math.max(0, liDepth - 1); nl(); return; }
      if (name === "pre") { pre = Math.max(0, pre - 1); out.push("\n```"); nl(2); return; }
      if (name === "code" && !pre) { out.push("`"); return; }
      if (name === "blockquote") { quote = Math.max(0, quote - 1); nl(2); return; }
      if (name === "a" && link) {
        if (link.text.trim()) out.push(`](${link.href})`); else out[link.idx] = "";
        link = undefined; return;
      }
      if (BLOCK.has(name)) nl(2);
    } else {
      if (skip) return;
      if (inTitle) { title += t.text; return; }
      if (mainOnly && mainDepth === 0) return;
      const raw = decodeEntities(t.text);
      const s = pre ? raw.replace(/[ \t]/g, "\u0001") : raw.replace(/\s+/g, " "); // \u0001 protects code indentation from line trimming
      if (!s) return;
      if (link) link.text += s;
      out.push(s);
    }
  });
  let text = out.join("")
    .split("\n").map((l) => {
      const list = /^((?: {2})*)(- |\d+\. )/.exec(l); // keep list indentation, trim everything else
      const body = list ? l.slice(list[1]!.length) : l.trimStart();
      return (list ? list[1]! : "") + body.replace(/[ \t]{2,}/g, " ").trimEnd();
    }).join("\n")
    .replace(/\[\s*\]\([^)]*\)/g, "")
    .replace(/\n{3,}/g, "\n\n").trim();
  // drop consecutive duplicate lines and pure-punctuation lines
  const lines: string[] = [];
  for (const l of text.split("\n")) {
    if (l && /^[\s|\-_=*•·]+$/.test(l)) continue;
    if (l && lines[lines.length - 1] === l) continue;
    lines.push(l);
  }
  text = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\u0001/g, " ").trim();
  return { title: clean(title) || ogTitle, description, text };
}

/** Convert an HTML document into compact markdown-ish text: headings, lists, tables, code and absolute links kept; chrome/ads/scripts dropped. */
export function htmlToReadable(html: string, baseUrl: string): Readable {
  const hasMain = /<(main|article)\b/i.test(html);
  if (hasMain) {
    const m = render(html, baseUrl, true);
    if (m.text.length >= 400) return m;
  }
  return render(html, baseUrl, false);
}
