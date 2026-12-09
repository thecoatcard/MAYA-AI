import { z } from "zod";
import { blocksHtml, blocksText, defaultMdStyle, inlineHtml, inlineText, parseInline, parseMarkdown, type Block, type MdStyle } from "./markdown.js";
import { htmlToText, sanitizeHtml, MAX_HTML_BYTES } from "./sanitize.js";
import { FONT, NEUTRAL, THEME_NAMES, esc, resolveTheme, safeUrl, mix, type Theme } from "./util.js";

export const MAX_EMAIL_BYTES = 2 * 1024 * 1024;
const GMAIL_CLIP = 102 * 1024;
const CONTENT_W = 544; // 600 - 2 * 28 padding
const SIDE = 28;

/** A local image that ships as an inline (CID) attachment. */
export interface LocalImage { cid: string; filename: string; contentType: string; content: Buffer }

// ---------- block schema (flat on purpose: friendlier to LLM tool-calling than a oneOf union) ----------
export const BLOCK_TYPES = ["hero", "heading", "paragraph", "button", "list", "columns", "card", "divider", "quote", "image", "footer"] as const;
export const blockSchema = z.object({
  type: z.enum(BLOCK_TYPES),
  title: z.string().max(300).optional().describe("hero/card/column heading."),
  subtitle: z.string().max(500).optional().describe("hero subtitle."),
  text: z.string().max(20000).optional().describe("Markdown for paragraph/quote/card/heading/footer."),
  label: z.string().max(100).optional().describe("button label."),
  url: z.string().max(2048).optional().describe("button link or image URL (https only)."),
  imageUrl: z.string().max(2048).optional().describe("hero/card image (https URL)."),
  imagePath: z.string().max(500).optional().describe("hero/card/image local file inside the working directory (png/jpg/gif, 5 MB); sent inline."),
  alt: z.string().max(300).optional().describe("image alt text (required for images)."),
  width: z.number().int().min(16).max(600).optional().describe("image width in px."),
  level: z.number().int().min(1).max(3).optional().describe("heading level."),
  items: z.array(z.string().max(1000)).max(50).optional().describe("list items (inline markdown)."),
  ordered: z.boolean().optional(),
  align: z.enum(["left", "center"]).optional().describe("button/heading alignment."),
  columns: z.array(z.object({ title: z.string().max(200).optional(), text: z.string().max(5000) })).max(2).optional().describe("exactly 2 columns."),
  buttonLabel: z.string().max(100).optional().describe("card button label."),
  buttonUrl: z.string().max(2048).optional().describe("card button URL."),
  cite: z.string().max(200).optional().describe("quote attribution."),
  links: z.array(z.object({ label: z.string().max(100), url: z.string().max(2048) })).max(8).optional().describe("footer links."),
  accent: z.boolean().optional().describe("card: emphasise with an accent stripe."),
});
export type EmailBlock = z.infer<typeof blockSchema>;

export interface RenderInput {
  format?: "plain" | "professional" | "custom";
  subject: string;
  /** Markdown body (plain/professional) or intro text. */
  body?: string;
  preheader?: string;
  signature?: string;
  senderName?: string;
  theme?: string;
  accent?: string;
  blocks?: EmailBlock[];
  /** custom only: HTML fragment, sanitised. */
  html?: string;
  /** Pre-loaded local images keyed by the path the model used. */
  images?: ReadonlyMap<string, LocalImage>;
}
export interface RenderedEmail { subject: string; text: string; html?: string; inline: LocalImage[]; warnings: string[] }

// ---------- shell ----------
const cleanHeader = (s: string) => s.replace(/[\r\n]+/g, " ").replace(new RegExp(String.fromCharCode(0x2028) + "|" + String.fromCharCode(0x2029), "g"), " ").trim();
const preheaderHtml = (p: string | undefined) => {
  const t = (p ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
  if (!t) return "";
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;visibility:hidden;color:#f3f4f6">${esc(t)}${"&#847;&zwnj;&nbsp;".repeat(Math.max(0, Math.ceil((120 - t.length) / 3)))}</div>`;
};

const DARK_CSS = `:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (max-width:620px){.cc-pad{padding-left:20px!important;padding-right:20px!important}.cc-col{max-width:100%!important}.cc-hero-title{font-size:24px!important;line-height:30px!important}}
@media (prefers-color-scheme:dark){.cc-page{background-color:#111827!important}.cc-card{background-color:#1f2937!important;border-color:#374151!important}.cc-text,.cc-text *{color:#e5e7eb!important}.cc-muted{color:#9ca3af!important}.cc-link{color:#a5b4fc!important}.cc-border{border-color:#374151!important}.cc-soft{background-color:#273244!important}.cc-quote{background-color:#273244!important;color:#d1d5db!important}.cc-code,.cc-icode,.cc-th{background-color:#111827!important;color:#e5e7eb!important}.cc-th{background-color:#374151!important}}
[data-ogsc] .cc-text{color:#e5e7eb!important}[data-ogsc] .cc-link{color:#a5b4fc!important}`;

function shell(o: { subject: string; preheader?: string; rows: string; theme: Theme }): string {
  const card = `<table role="presentation" class="cc-card" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${NEUTRAL.card}" style="width:100%;max-width:600px;background-color:${NEUTRAL.card};border:1px solid ${NEUTRAL.border};border-radius:8px">\n${o.rows}\n</table>`;
  return `<!DOCTYPE html>
<html lang="en" dir="auto" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(o.subject)}</title>
<!--[if mso]><style>table,td,th,p,a,h1,h2,h3{font-family:Arial,Helvetica,sans-serif!important}</style><![endif]-->
<style>${DARK_CSS}</style>
</head>
<body class="cc-page" style="margin:0;padding:0;width:100%;background-color:${NEUTRAL.page};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%">
${preheaderHtml(o.preheader)}
<table role="presentation" class="cc-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${NEUTRAL.page}" style="width:100%;background-color:${NEUTRAL.page}"><tr><td align="center" style="padding:24px 12px">
<!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
${card}
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>`;
}

const row = (inner: string, o: { top?: number; bottom?: number; align?: string; extra?: string } = {}) =>
  `<tr><td class="cc-pad" ${o.align ? `align="${o.align}" ` : ""}style="padding:${o.top ?? 0}px ${SIDE}px ${o.bottom ?? 0}px${o.extra ? ";" + o.extra : ""}">${inner}</td></tr>`;

const mdStyleFor = (t: Theme, size = 16): MdStyle => ({ ...defaultMdStyle(t.link, t.accent), size, line: Math.round(size * 1.625) });

function button(label: string, url: string, t: Theme, align: "left" | "center" = "left"): string {
  const u = safeUrl(url);
  if (!u) throw new Error(`Button link must be an https, mailto or tel URL (got "${url.slice(0, 80)}")`);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" ${align === "center" ? 'align="center" ' : ""}style="margin:8px ${align === "center" ? "auto" : "0"} 20px"><tr><td align="center" bgcolor="${t.accent}" style="background-color:${t.accent};border-radius:6px"><a href="${esc(u)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:700;line-height:20px;color:${t.onAccent};text-decoration:none;border-radius:6px;mso-padding-alt:0">${esc(label)}</a></td></tr></table>`;
}

// ---------- image handling ----------
class Images {
  used = new Map<string, LocalImage>();
  constructor(private lib: ReadonlyMap<string, LocalImage> = new Map()) {}
  /** Returns a src for https URLs or local paths (as cid:). */
  src(o: { url?: string; path?: string }, where: string): string {
    if (o.path) {
      const li = this.lib.get(o.path);
      if (!li) throw new Error(`${where}: local image "${o.path}" was not loaded (must be a png/jpg/gif inside the working directory, max 5 MB).`);
      this.used.set(li.cid, li);
      return `cid:${li.cid}`;
    }
    if (o.url) {
      const u = safeUrl(o.url, ["https"]);
      if (!u) throw new Error(`${where}: images must be https URLs or local files (data:, http: and other schemes are not allowed).`);
      return u;
    }
    throw new Error(`${where}: an image needs url or imagePath.`);
  }
  localFromHtml = (src: string): string | undefined => {
    const li = this.lib.get(src.trim());
    if (!li) return undefined;
    this.used.set(li.cid, li);
    return `cid:${li.cid}`;
  };
}
const imgTag = (src: string, alt: string, width: number, extra = "") => `<img src="${esc(src)}" alt="${esc(alt)}" width="${width}" style="display:block;border:0;outline:none;text-decoration:none;width:100%;max-width:${width}px;height:auto;${extra}">`;

// ---------- blocks ----------
function renderBlock(b: EmailBlock, n: number, t: Theme, imgs: Images, texts: string[]): string {
  const where = `blocks[${n}] (${b.type})`;
  const need = (v: unknown, name: string) => { if (v === undefined || v === "") throw new Error(`${where}: "${name}" is required.`); };
  const st = mdStyleFor(t);
  const md = (s: string, style = st) => blocksHtml(parseMarkdown(s), style);
  const mdText = (s: string) => blocksText(parseMarkdown(s));
  switch (b.type) {
    case "hero": {
      need(b.title, "title");
      const img = b.imageUrl || b.imagePath ? imgs.src({ url: b.imageUrl, path: b.imagePath }, where) : undefined;
      texts.push(`${b.title!.toUpperCase()}\n${"=".repeat(Math.min([...b.title!].length, 60))}${b.subtitle ? `\n${b.subtitle}` : ""}`);
      const hero = `<tr><td class="cc-pad" align="center" bgcolor="${t.dark}" style="padding:44px ${SIDE}px ${img ? 28 : 44}px;background-color:${t.dark};background-image:linear-gradient(135deg,${t.accent},${t.dark});border-radius:${img ? "8px 8px 0 0" : "8px 8px 0 0"};text-align:center"><h1 dir="auto" class="cc-hero-title" style="margin:0;font-family:${FONT};font-size:30px;line-height:38px;font-weight:800;color:${t.onAccent}">${esc(b.title!)}</h1>${b.subtitle ? `<p dir="auto" style="margin:12px 0 0;font-family:${FONT};font-size:17px;line-height:26px;color:${t.subtitle}">${esc(b.subtitle)}</p>` : ""}</td></tr>`;
      const image = img ? `<tr><td style="padding:0;font-size:0;line-height:0">${imgTag(img, b.alt ?? "", 600, "border-radius:0")}</td></tr>` : "";
      return hero + image + `<tr><td style="height:24px;font-size:0;line-height:0">&nbsp;</td></tr>`;
    }
    case "heading": {
      need(b.text ?? b.title, "text");
      const txt = (b.text ?? b.title)!;
      const lvl = b.level ?? 2;
      const sz = [0, 28, 22, 18][lvl];
      texts.push(lvl === 1 ? `${txt.toUpperCase()}\n${"=".repeat(Math.min([...txt].length, 60))}` : lvl === 2 ? `${txt}\n${"-".repeat(Math.min([...txt].length, 60))}` : txt);
      return row(`<h${lvl} dir="auto" class="cc-text" style="margin:12px 0 12px;font-family:${FONT};font-size:${sz}px;line-height:${Math.round(sz * 1.3)}px;font-weight:700;color:#111827;text-align:${b.align ?? "left"}">${inlineHtml(parseInline(txt), st)}</h${lvl}>`);
    }
    case "paragraph": {
      need(b.text, "text");
      texts.push(mdText(b.text!));
      return row(md(b.text!), { top: 8 });
    }
    case "button": {
      need(b.label, "label"); need(b.url, "url");
      texts.push(`${b.label}: ${safeUrl(b.url!) ?? b.url}`);
      return row(button(b.label!, b.url!, t, b.align ?? "left"), { align: b.align === "center" ? "center" : undefined });
    }
    case "list": {
      if (!b.items?.length) throw new Error(`${where}: "items" is required.`);
      const list: Block = { t: "list", ordered: !!b.ordered, start: 1, items: b.items.map((s) => ({ c: parseInline(s), kids: [] })) };
      texts.push(blocksText([list]));
      return row(blocksHtml([list], st), { top: 8 });
    }
    case "columns": {
      if (!b.columns || b.columns.length !== 2) throw new Error(`${where}: "columns" needs exactly 2 entries.`);
      const small = mdStyleFor(t, 15);
      const cols = b.columns.map((c) => {
        texts.push(`${c.title ? c.title + "\n" : ""}${mdText(c.text)}`);
        const head = c.title ? `<h3 dir="auto" class="cc-text" style="margin:0 0 6px;font-family:${FONT};font-size:17px;line-height:24px;font-weight:700;color:#111827">${esc(c.title)}</h3>` : "";
        return head + md(c.text, small);
      });
      const colHtml = (c: string, w: number) => `<div class="cc-col" style="display:inline-block;width:100%;max-width:${w}px;vertical-align:top"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%"><tr><td align="left" style="padding:0 8px;text-align:left">${c}</td></tr></table></div>`;
      const w = CONTENT_W / 2;
      return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%"><tr><td align="center" style="font-size:0;line-height:0;text-align:center"><!--[if mso]><table role="presentation" width="${CONTENT_W}" cellpadding="0" cellspacing="0" border="0"><tr><td width="${w}" valign="top"><![endif]-->${colHtml(cols[0], w)}<!--[if mso]></td><td width="${w}" valign="top"><![endif]-->${colHtml(cols[1], w)}<!--[if mso]></td></tr></table><![endif]--></td></tr></table>`, { top: 8, extra: "padding-left:20px;padding-right:20px;text-align:left" });
    }
    case "card": {
      if (!b.title && !b.text) throw new Error(`${where}: needs title or text.`);
      const img = b.imageUrl || b.imagePath ? imgs.src({ url: b.imageUrl, path: b.imagePath }, where) : undefined;
      const parts: string[] = [];
      if (img) parts.push(`<div style="margin:0 0 14px">${imgTag(img, b.alt ?? "", CONTENT_W - 40, "border-radius:6px")}</div>`);
      if (b.title) parts.push(`<h3 dir="auto" class="cc-text" style="margin:0 0 8px;font-family:${FONT};font-size:19px;line-height:26px;font-weight:700;color:#111827">${esc(b.title)}</h3>`);
      if (b.text) parts.push(md(b.text, { ...st, size: 15, line: 24, gap: 12 }));
      if (b.buttonLabel && b.buttonUrl) parts.push(button(b.buttonLabel, b.buttonUrl, t));
      texts.push(`${b.title ? b.title + "\n" : ""}${b.text ? mdText(b.text) : ""}${b.buttonLabel && b.buttonUrl ? `\n${b.buttonLabel}: ${b.buttonUrl}` : ""}`.trim());
      const stripe = b.accent ? `border-left:4px solid ${t.accent};` : "";
      return row(`<table role="presentation" class="cc-soft cc-border" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${t.soft}" style="background-color:${t.soft};border:1px solid ${mix(t.accent, "#ffffff", 0.8)};${stripe}border-radius:8px"><tr><td style="padding:20px 20px 8px">${parts.join("")}</td></tr></table>`, { top: 8, bottom: 8 });
    }
    case "divider":
      texts.push("-".repeat(40));
      return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%"><tr><td class="cc-border" style="border-top:1px solid ${NEUTRAL.border};font-size:0;line-height:0;height:1px">&nbsp;</td></tr></table>`, { top: 12, bottom: 12 });
    case "quote": {
      need(b.text, "text");
      texts.push(`${mdText(b.text!).split("\n").map((l) => "> " + l).join("\n")}${b.cite ? `\n> - ${b.cite}` : ""}`);
      const q = `<blockquote class="cc-quote" style="margin:0;padding:14px 18px;border-left:4px solid ${t.accent};background-color:${t.soft};color:${NEUTRAL.quoteText}">${blocksHtml(parseMarkdown(b.text!), { ...st, text: NEUTRAL.quoteText, size: 17, line: 27 }, true)}${b.cite ? `<p dir="auto" class="cc-muted" style="margin:8px 0 0;font-family:${FONT};font-size:14px;line-height:20px;color:${NEUTRAL.muted}">&mdash; ${esc(b.cite)}</p>` : ""}</blockquote>`;
      return row(q, { top: 8, bottom: 8 });
    }
    case "image": {
      const src = imgs.src({ url: b.url ?? b.imageUrl, path: b.imagePath }, where);
      if (!b.alt) throw new Error(`${where}: "alt" text is required for images.`);
      const w = Math.min(b.width ?? CONTENT_W, CONTENT_W);
      texts.push(`[${b.alt}]`);
      return row(imgTag(src, b.alt, w, b.align === "center" ? "margin:0 auto;" : ""), { top: 8, bottom: 8, align: b.align === "center" ? "center" : undefined });
    }
    case "footer": {
      const links = (b.links ?? []).map((l) => { const u = safeUrl(l.url); if (!u) throw new Error(`${where}: link "${l.label}" must be https, mailto or tel.`); return { label: l.label, u }; });
      if (!b.text && !links.length) throw new Error(`${where}: needs text or links.`);
      const small = { ...mdStyleFor(t, 13), line: 20, gap: 8, text: NEUTRAL.muted };
      texts.push(`--\n${b.text ? mdText(b.text) + "\n" : ""}${links.map((l) => `${l.label}: ${l.u.replace(/^mailto:/, "")}`).join("\n")}`.trim());
      const linkHtml = links.length ? `<p style="margin:0;font-family:${FONT};font-size:13px;line-height:20px;color:${NEUTRAL.muted}">${links.map((l) => `<a href="${esc(l.u)}" target="_blank" rel="noopener noreferrer" class="cc-link" style="color:${t.link};text-decoration:underline">${esc(l.label)}</a>`).join(" &nbsp;&middot;&nbsp; ")}</p>` : "";
      return `<tr><td class="cc-pad cc-soft" align="center" bgcolor="${t.soft}" style="padding:20px ${SIDE}px;background-color:${t.soft};border-radius:0 0 8px 8px;text-align:center;border-top:1px solid ${NEUTRAL.border}">${b.text ? `<div class="cc-muted" style="color:${NEUTRAL.muted}">${md(b.text, small).replace(/<p /g, '<p align="center" ')}</div>` : ""}${linkHtml}</td></tr>`;
    }
  }
}

// ---------- signature ----------
function signatureRows(t: Theme, senderName?: string, signature?: string): { html: string; text: string } {
  if (!senderName?.trim() && !signature?.trim()) return { html: "", text: "" };
  const st = { ...mdStyleFor(t, 14), line: 21, gap: 4, text: "#374151" };
  const name = senderName?.trim() ? `<p dir="auto" class="cc-text" style="margin:0 0 4px;font-family:${FONT};font-size:15px;line-height:22px;font-weight:700;color:#111827">${esc(senderName.trim())}</p>` : "";
  const sig = signature?.trim() ? blocksHtml(parseMarkdown(signature), st) : "";
  const html = `<tr><td class="cc-pad" style="padding:8px ${SIDE}px 28px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%"><tr><td class="cc-border" style="border-top:1px solid ${NEUTRAL.border};padding-top:16px">${name}${sig}</td></tr></table></td></tr>`;
  const text = `-- \n${[senderName?.trim(), signature?.trim() ? blocksText(parseMarkdown(signature)) : ""].filter(Boolean).join("\n")}`;
  return { html, text };
}

const finish = (subject: string, html: string, text: string, imgs: Images, warnings: string[]): RenderedEmail => {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_EMAIL_BYTES) throw new Error(`Rendered email is ${Math.round(bytes / 1024)} KB, over the ${MAX_EMAIL_BYTES / 1024 / 1024} MB cap; shorten it.`);
  if (bytes > GMAIL_CLIP) warnings.push(`HTML is ${Math.round(bytes / 1024)} KB: Gmail clips messages over ~102 KB ("View entire message"). Consider shortening.`);
  return { subject, html, text: text.replace(/\n{3,}/g, "\n\n").trim() + "\n", inline: [...imgs.used.values()], warnings };
};

export function renderProfessional(i: RenderInput): RenderedEmail {
  const subject = cleanHeader(i.subject);
  const t = resolveTheme(i.theme ?? (i.accent ? undefined : "slate"), i.accent);
  const body = i.body ?? "";
  if (!body.trim()) throw new Error("body is required for a professional email.");
  const blocks = parseMarkdown(body);
  const sig = signatureRows(t, i.senderName, i.signature);
  const rows = `<tr><td height="4" bgcolor="${t.accent}" style="height:4px;font-size:0;line-height:0;background-color:${t.accent};border-radius:8px 8px 0 0">&nbsp;</td></tr>
${row(blocksHtml(blocks, mdStyleFor(t)), { top: 28, bottom: sig.html ? 4 : 20 })}
${sig.html}`;
  const html = shell({ subject, preheader: i.preheader, rows, theme: t });
  const text = [blocksText(blocks), sig.text].filter(Boolean).join("\n\n");
  return finish(subject, html, text, new Images(), []);
}

export function renderCustom(i: RenderInput): RenderedEmail {
  const subject = cleanHeader(i.subject);
  const t = resolveTheme(i.theme, i.accent);
  const imgs = new Images(i.images);
  const warnings: string[] = [];
  const texts: string[] = [];
  const rows: string[] = [];
  const blocks = i.blocks ?? [];
  if (blocks.length > 60) throw new Error("At most 60 blocks per email.");
  if (!blocks.length && !i.html?.trim() && !i.body?.trim()) throw new Error('A custom email needs "blocks" and/or "html" (or a markdown "body").');
  const hasHero = blocks[0]?.type === "hero";
  const hasFooter = blocks[blocks.length - 1]?.type === "footer";
  if (!hasHero) rows.push(`<tr><td height="6" bgcolor="${t.accent}" style="height:6px;font-size:0;line-height:0;background-color:${t.accent};border-radius:8px 8px 0 0">&nbsp;</td></tr><tr><td style="height:20px;font-size:0;line-height:0">&nbsp;</td></tr>`);
  const pushBlock = (b: EmailBlock, n: number) => rows.push(renderBlock(b, n, t, imgs, texts));
  blocks.forEach((b, n) => { if (b.type !== "footer" || n !== blocks.length - 1) pushBlock(b, n); });
  if (i.body?.trim()) { texts.push(blocksText(parseMarkdown(i.body))); rows.push(row(blocksHtml(parseMarkdown(i.body), mdStyleFor(t)), { top: 8 })); }
  if (i.html?.trim()) {
    const d = (css: string) => `font-family:${FONT};${css}`;
    const s = sanitizeHtml(i.html, {
      localImage: imgs.localFromHtml, allowCid: new Set([...(i.images?.values() ?? [])].map((x) => x.cid)),
      defaults: {
        p: d(`margin:0 0 16px;font-size:16px;line-height:26px;color:${NEUTRAL.text}`),
        h1: d(`margin:0 0 12px;font-size:28px;line-height:36px;color:#111827`), h2: d(`margin:0 0 12px;font-size:22px;line-height:29px;color:#111827`), h3: d(`margin:0 0 8px;font-size:18px;line-height:24px;color:#111827`),
        a: `color:${t.link};text-decoration:underline`,
        ul: d(`margin:0 0 16px;padding:0 0 0 24px;font-size:16px;line-height:26px;color:${NEUTRAL.text}`), ol: d(`margin:0 0 16px;padding:0 0 0 26px;font-size:16px;line-height:26px;color:${NEUTRAL.text}`),
        li: d(`margin:0 0 6px;font-size:16px;line-height:26px;color:${NEUTRAL.text}`),
        blockquote: `margin:0 0 16px;padding:10px 16px;border-left:4px solid ${t.accent};background-color:${t.soft}`,
        td: d(`font-size:16px;line-height:24px;color:${NEUTRAL.text}`), th: d(`font-size:16px;line-height:24px;color:${NEUTRAL.text};text-align:left`),
        div: d(`font-size:16px;line-height:26px;color:${NEUTRAL.text}`), span: "", table: "border-collapse:collapse",
      },
    });
    if (s.removed.length) warnings.push(`Sanitizer removed from "html": ${s.removed.slice(0, 12).join(", ")}.`);
    texts.push(htmlToText(s.html));
    rows.push(row(s.html, { top: 8 }));
  }
  const sig = signatureRows(t, i.senderName, i.signature);
  if (sig.html) { rows.push(sig.html); texts.push(sig.text); }
  if (hasFooter) pushBlock(blocks[blocks.length - 1], blocks.length - 1);
  else rows.push(`<tr><td style="height:24px;font-size:0;line-height:0">&nbsp;</td></tr>`);
  const html = shell({ subject, preheader: i.preheader, rows: rows.join("\n"), theme: t });
  return finish(subject, html, texts.join("\n\n"), imgs, warnings);
}

export function renderPlain(i: RenderInput): RenderedEmail {
  const body = i.body ?? "";
  if (!body.trim()) throw new Error("body is required.");
  const sig = i.senderName?.trim() || i.signature?.trim() ? `\n\n-- \n${[i.senderName?.trim(), i.signature?.trim()].filter(Boolean).join("\n")}` : "";
  return { subject: cleanHeader(i.subject), text: body + sig, inline: [], warnings: [] };
}

export function renderEmail(i: RenderInput): RenderedEmail {
  switch (i.format ?? "plain") {
    case "professional": return renderProfessional(i);
    case "custom": return renderCustom(i);
    default: return renderPlain(i);
  }
}

export { THEME_NAMES, inlineText };
