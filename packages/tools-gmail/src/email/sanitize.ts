import { decodeEntities, esc, safeUrl } from "./util.js";

export const MAX_HTML_BYTES = 300 * 1024;

/** Elements removed together with everything inside them. */
const DROP_WITH_CONTENT = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "noscript", "template", "svg", "math", "textarea", "select", "title", "head", "audio", "video", "canvas", "xmp", "noembed", "noframes", "plaintext", "portal", "dialog", "map"]);
/** Elements removed, their (sanitised) children kept. */
const UNWRAP = new Set(["form", "input", "button", "label", "fieldset", "legend", "option", "optgroup", "link", "meta", "base", "html", "body", "font", "main", "section", "article", "header", "footer", "nav", "aside", "figure", "figcaption", "details", "summary", "picture", "source", "track", "param", "bdi", "bdo", "ins", "del", "mark", "cite", "q", "kbd", "samp", "var", "dfn", "time", "address", "dl", "dt", "dd", "center_"]);
const ALLOWED = new Set(["a", "abbr", "b", "blockquote", "br", "caption", "center", "code", "col", "colgroup", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "li", "ol", "p", "pre", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul"]);
const VOID = new Set(["br", "hr", "img", "col"]);

const GLOBAL_ATTRS = new Set(["style", "align", "dir", "lang", "title", "role"]);
const TAG_ATTRS: Record<string, string[]> = {
  a: ["href"], img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan", "width", "height", "valign", "bgcolor", "nowrap"], th: ["colspan", "rowspan", "width", "height", "valign", "bgcolor", "scope"],
  table: ["width", "cellpadding", "cellspacing", "border", "bgcolor"], tr: ["valign", "bgcolor"], col: ["width", "span"], colgroup: ["span"], ol: ["start", "type"],
  hr: ["width"],
};

const CSS_ALLOWED = new Set([
  "color", "background-color", "background", "font-family", "font-size", "font-weight", "font-style", "line-height", "text-align", "text-decoration", "text-transform", "text-indent", "letter-spacing", "word-spacing", "white-space", "word-break", "word-wrap", "overflow-wrap", "vertical-align", "direction",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-width", "border-style", "border-radius", "border-collapse", "border-spacing",
  "width", "max-width", "min-width", "height", "max-height", "min-height", "display", "list-style-type", "list-style", "table-layout", "box-sizing",
]);
const DISPLAY_OK = /^(block|inline|inline-block|table|table-row|table-cell|table-header-group|table-row-group)$/;
const CSS_BAD = /url\s*\(|expression|javascript|vbscript|@import|\\|<|>|behavior|binding|image-set|\/\*|var\s*\(|attr\s*\(/i;

export interface SanitizeOptions {
  /** Resolve a non-https <img src> (a local path) to a `cid:` URL, or undefined to drop the image. */
  localImage?: (src: string) => string | undefined;
  /** cid: values that may appear in <img src>. */
  allowCid?: ReadonlySet<string>;
  /** Default inline style per tag, applied under whatever the model supplied. */
  defaults?: Record<string, string>;
}
export interface Sanitized { html: string; removed: string[]; images: number }

const note = (removed: string[], what: string) => { if (removed.length < 50 && !removed.includes(what)) removed.push(what); };

/** Filter a style attribute through the property/value allowlist. */
export function sanitizeCss(style: string, removed: string[] = []): string {
  const out: string[] = [];
  for (const decl of decodeEntities(style).split(";")) {
    const i = decl.indexOf(":");
    if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    let val = decl.slice(i + 1).trim().replace(/\s*!important\s*$/i, "");
    if (!CSS_ALLOWED.has(prop)) { note(removed, `css:${prop}`); continue; }
    // eslint-disable-next-line no-control-regex
    if (!val || CSS_BAD.test(val) || /[\u0000-\u001f]/.test(val) || val.length > 200) { note(removed, `css-value:${prop}`); continue; }
    if (prop === "display" && !DISPLAY_OK.test(val.toLowerCase())) { note(removed, "css:display"); continue; }
    if (prop === "background" && !/^(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\))$/i.test(val)) { note(removed, "css-value:background"); continue; }
    if (/^(width|max-width|min-width)$/.test(prop)) {
      const m = /^(\d+(?:\.\d+)?)px$/i.exec(val);
      if (m && parseFloat(m[1]) > 600) val = "600px";
    }
    out.push(`${prop}:${val}`);
  }
  return out.join(";");
}

const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
function parseAttrs(src: string): Map<string, string> {
  const m = new Map<string, string>();
  ATTR.lastIndex = 0;
  let x: RegExpExecArray | null;
  while ((x = ATTR.exec(src))) {
    const name = x[1].toLowerCase();
    if (!m.has(name)) m.set(name, decodeEntities(x[2] ?? x[3] ?? x[4] ?? ""));
  }
  return m;
}
const px = (v: string | undefined) => { if (!v) return undefined; const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(v); return m ? parseFloat(m[1]) : undefined; };

/**
 * Strict allowlist HTML sanitizer for the email "html" escape hatch.
 * Output is re-serialised from tokens (never string-patched), so malformed input cannot survive.
 */
export function sanitizeHtml(input: string, opts: SanitizeOptions = {}): Sanitized {
  if (Buffer.byteLength(input, "utf8") > MAX_HTML_BYTES) throw new Error(`HTML fragment is larger than ${MAX_HTML_BYTES / 1024} KB; shorten it.`);
  const removed: string[] = [];
  let images = 0;
  const out: string[] = [];
  const stack: { name: string; emitted: boolean }[] = [];
  const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/y;
  let i = 0;
  const text = (t: string) => { if (t) out.push(esc(decodeEntities(t))); };

  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt < 0) { text(input.slice(i)); break; }
    text(input.slice(i, lt));
    i = lt;
    if (input.startsWith("<!--", i)) { const e = input.indexOf("-->", i + 4); note(removed, "comment"); i = e < 0 ? input.length : e + 3; continue; }
    if (/^<[!?]/.test(input.slice(i, i + 2))) { const e = input.indexOf(">", i); i = e < 0 ? input.length : e + 1; continue; }
    TAG.lastIndex = i;
    const m = TAG.exec(input);
    if (!m) { out.push("&lt;"); i++; continue; }
    i += m[0].length;
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();

    if (DROP_WITH_CONTENT.has(name)) {
      note(removed, name);
      if (!closing && !/\/\s*$/.test(m[3])) {
        const re = new RegExp(`</${name}[\\s/>]`, "i");
        const rest = input.slice(i);
        const f = re.exec(rest);
        if (!f) { i = input.length; } else { const e = rest.indexOf(">", f.index); i += e < 0 ? rest.length : e + 1; }
      }
      continue;
    }
    if (!ALLOWED.has(name)) { if (!closing || !UNWRAP.has(name)) note(removed, name); continue; }
    if (closing) {
      const k = stack.map((s) => s.name).lastIndexOf(name);
      if (k < 0) continue;
      while (stack.length > k) { const s = stack.pop()!; if (s.emitted) out.push(`</${s.name}>`); }
      continue;
    }
    const attrs = parseAttrs(m[3]);
    for (const k of attrs.keys()) if (k.startsWith("on")) note(removed, `attr:${k}`);

    let tag = name;
    const kept: string[] = [];
    let drop = false;
    const allowed = new Set([...GLOBAL_ATTRS, ...(TAG_ATTRS[name] ?? [])]);
    let style = opts.defaults?.[name] ?? "";
    for (const [k, v] of attrs) {
      if (!allowed.has(k)) { if (!k.startsWith("on")) note(removed, `attr:${k}`); continue; }
      // eslint-disable-next-line no-control-regex
      const val = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
      if (k === "style") { style = (style ? style.replace(/;?$/, ";") : "") + sanitizeCss(val, removed); continue; }
      if (k === "href") {
        const u = safeUrl(val);
        if (!u) { note(removed, "unsafe-link"); drop = true; } else kept.push(`href="${esc(u)}"`);
        continue;
      }
      if (k === "src") continue; // handled below
      if (k === "role") { if (/^(presentation|none|article|note|list|listitem)$/.test(val)) kept.push(`role="${val}"`); continue; }
      if (k === "dir") { if (/^(ltr|rtl|auto)$/i.test(val)) kept.push(`dir="${val.toLowerCase()}"`); continue; }
      if (k === "bgcolor") { if (/^#[0-9a-f]{3,8}$|^[a-z]+$/i.test(val)) kept.push(`bgcolor="${esc(val)}"`); continue; }
      if (["width", "height", "cellpadding", "cellspacing", "border", "colspan", "rowspan", "span", "start"].includes(k)) {
        const pct = /^(\d{1,3})%$/.exec(val);
        if (pct && (k === "width")) { kept.push(`${k}="${Math.min(100, +pct[1])}%"`); continue; }
        const n = px(val);
        if (n === undefined) continue;
        kept.push(`${k}="${k === "width" ? Math.min(n, 600) : n}"`);
        continue;
      }
      kept.push(`${k}="${esc(val.slice(0, 300))}"`);
    }

    if (name === "img") {
      const src = (attrs.get("src") ?? "").trim();
      const w = px(attrs.get("width")), h = px(attrs.get("height"));
      const cssW = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)?.[1], cssH = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)?.[1];
      const ww = w ?? (cssW ? +cssW : undefined), hh = h ?? (cssH ? +cssH : undefined);
      if ((ww !== undefined && ww <= 2) || (hh !== undefined && hh <= 2)) { note(removed, "tracking-pixel"); continue; }
      let finalSrc: string | undefined;
      const https = safeUrl(src, ["https"]);
      const cid = /^cid:([A-Za-z0-9._@-]{1,120})$/.exec(decodeEntities(src).trim());
      if (https) finalSrc = https;
      else if (cid && opts.allowCid?.has(cid[1])) finalSrc = `cid:${cid[1]}`;
      else if (!/^[a-z][a-z0-9+.-]*:/i.test(decodeEntities(src).replace(/[\s\u0000-\u001f]+/g, "")) && opts.localImage) finalSrc = opts.localImage(src);
      if (!finalSrc) { note(removed, "unsafe-image"); continue; }
      images++;
      kept.push(`src="${esc(finalSrc)}"`);
      if (!attrs.has("alt")) kept.push('alt=""');
      style = "display:block;border:0;max-width:100%;height:auto;" + style;
    }
    if (name === "a") {
      if (!attrs.has("href")) drop = true;
      if (drop) { stack.push({ name, emitted: false }); continue; }
      kept.push('target="_blank"', 'rel="noopener noreferrer"');
    }
    if (name !== "a" && name !== "img") drop = false;
    if (style) kept.push(`style="${esc(style)}"`);
    out.push(`<${tag}${kept.length ? " " + kept.join(" ") : ""}>`);
    tag = name;
    if (!VOID.has(name)) stack.push({ name, emitted: true });
  }
  while (stack.length) { const s = stack.pop()!; if (s.emitted) out.push(`</${s.name}>`); }
  return { html: out.join(""), removed, images };
}

/** Plain-text rendering of already-sanitised HTML (used for the text/plain alternative of the html escape hatch). */
export function htmlToText(html: string): string {
  let s = html;
  const links: string[] = [];
  s = s.replace(/<a [^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const t = decodeEntities(inner.replace(/<[^>]+>/g, "")).trim();
    const u = decodeEntities(href);
    const bare = u.replace(/^(mailto|tel):/i, "");
    links.push("");
    return !t || t === u || t === bare ? bare : `${t} (${bare})`;
  });
  s = s.replace(/<img [^>]*?alt="([^"]*)"[^>]*>/gi, (_m, alt: string) => (alt ? `[${decodeEntities(alt)}]` : ""));
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<hr[^>]*>/gi, "\n----------------------------------------\n");
  s = s.replace(/<li[^>]*>/gi, "\n- ").replace(/<\/(p|div|h[1-6]|ul|ol|blockquote|table|tr|pre|caption)>/gi, "\n\n").replace(/<\/t[dh]>/gi, " | ");
  s = s.replace(/ \| \n/g, "\n").replace(/<[^>]+>/g, "");
  s = decodeEntities(s).split(String.fromCharCode(0xa0)).join(" ");
  return s.split("\n").map((l) => l.replace(/[ \t]+$/g, "")).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
