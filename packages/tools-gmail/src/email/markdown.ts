import { esc, safeUrl, FONT, MONO, NEUTRAL } from "./util.js";

export type Inline =
  | { t: "text"; v: string } | { t: "code"; v: string } | { t: "br" }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };
export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "list"; ordered: boolean; start: number; items: { c: Inline[]; kids: Block[] }[] }
  | { t: "quote"; kids: Block[] }
  | { t: "code"; v: string }
  | { t: "hr" }
  | { t: "table"; align: ("left" | "center" | "right" | null)[]; head: Inline[][]; rows: Inline[][][] };

// ---------- inline ----------
const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>";
const ALNUM = /[A-Za-z0-9]/;
const MARKS = [["**", "strong"], ["__", "strong"], ["~~", "del"], ["*", "em"], ["_", "em"]] as const;

function findClose(s: string, from: number, mark: string): number {
  for (let j = from; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "\n" && mark.length === 1) return -1;
    if (s.startsWith(mark, j)) {
      if (mark[0] === "_" && ALNUM.test(s[j + 1] ?? "")) continue;
      if (mark.length === 1 && s[j - 1] === " ") continue;
      return j;
    }
  }
  return -1;
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => { if (buf) { out.push({ t: "text", v: buf }); buf = ""; } };
  let i = 0;
  scan: while (i < s.length) {
    const ch = s[i];
    const rest = () => s.slice(i);
    if (ch === "\\" && i + 1 < s.length && ESCAPABLE.includes(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (ch === "\n") { flush(); out.push({ t: "br" }); i++; continue; }
    if (ch === "`") {
      const m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest());
      if (m) { flush(); out.push({ t: "code", v: m[2].trim() }); i += m[0].length; continue; }
    }
    if (ch === "[") {
      const m = /^\[((?:[^[\]\\]|\\.|\[[^\]]*\])*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(rest());
      if (m) {
        flush();
        const href = safeUrl(m[2]);
        const kids = parseInline(m[1]);
        if (href) out.push({ t: "link", href, c: kids });
        else out.push(...kids, { t: "text", v: ` (${m[2]})` });
        i += m[0].length; continue;
      }
    }
    if (ch === "<") {
      const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest());
      if (m) {
        flush();
        const href = safeUrl(m[1]);
        out.push(href ? { t: "link", href, c: [{ t: "text", v: m[1].replace(/^mailto:/i, "") }] } : { t: "text", v: m[1] });
        i += m[0].length; continue;
      }
    }
    if ((ch === "h" || ch === "H") && (i === 0 || /[\s(]/.test(s[i - 1]))) {
      const m = /^https:\/\/[^\s<>"]+/i.exec(rest());
      if (m) {
        let url = m[0];
        while (/[.,;:!?'")\]]$/.test(url) && !(url.endsWith(")") && url.includes("("))) url = url.slice(0, -1);
        const href = safeUrl(url);
        if (href) { flush(); out.push({ t: "link", href, c: [{ t: "text", v: url }] }); i += url.length; continue; }
      }
    }
    for (const [mark, t] of MARKS) {
      if (!s.startsWith(mark, i)) continue;
      if (mark[0] === "_" && i > 0 && ALNUM.test(s[i - 1])) continue; // snake_case stays literal
      const close = findClose(s, i + mark.length, mark);
      if (close > i + mark.length) {
        flush();
        out.push({ t, c: parseInline(s.slice(i + mark.length, close)) } as Inline);
        i = close + mark.length;
        continue scan;
      }
    }
    buf += ch; i++;
  }
  flush();
  return out;
}

// ---------- blocks ----------
const SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const splitRow = (l: string) => {
  let t = l.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
};
const isTableAt = (l: string, next?: string) => l.includes("|") && next !== undefined && SEP.test(next) && next.includes("-") && (next.includes("|") || l.trim().startsWith("|"));
const isBlockStart = (l: string, next?: string) => /^\s{0,3}#{1,6}\s/.test(l) || /^\s{0,3}(```|~~~)/.test(l) || HR.test(l) || /^\s{0,3}>/.test(l) || LIST.test(l) || isTableAt(l, next);

export function parseMarkdown(md: string): Block[] {
  return parseBlocks(md.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"));
}

function parseList(lines: string[], i: number, first: RegExpExecArray): { block: Block; next: number } {
  const ordered = /\d/.test(first[2]);
  const base = first[1].length;
  const items: { c: Inline[]; kids: Block[] }[] = [];
  const start = ordered ? parseInt(first[2], 10) : 1;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
    const head: string[] = [m[3]];
    const nested: string[] = [];
    i++;
    while (i < lines.length) {
      const n = lines[i];
      if (!n.trim()) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j < lines.length && lines[j].search(/\S/) > base) { nested.push(""); i++; continue; }
        break;
      }
      const ind = n.search(/\S/);
      if (ind > base) { nested.push(n.slice(Math.min(ind, base + 2))); i++; continue; }
      if (LIST.test(n) || isBlockStart(n)) break;
      if (!nested.length) { head.push(n.trim()); i++; continue; }
      break;
    }
    items.push({ c: parseInline(head.join("\n")), kids: nested.length ? parseBlocks(nested) : [] });
    let j = i;
    while (j < lines.length && !lines[j].trim()) j++; // a blank line between sibling items keeps the list going
    if (j > i && j < lines.length) {
      const m2 = LIST.exec(lines[j]);
      if (m2 && m2[1].length === base && /\d/.test(m2[2]) === ordered) i = j;
    }
  }
  return { block: { t: "list", ordered, start, items }, next: i };
}

function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const fence = /^\s{0,3}(```+|~~~+)[^`]*$/.exec(l);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1].slice(0, 3))) body.push(lines[i++]);
      i++;
      out.push({ t: "code", v: body.join("\n") });
      continue;
    }
    if (HR.test(l)) { out.push({ t: "hr" }); i++; continue; }
    const h = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(l);
    if (h) { out.push({ t: "h", level: h[1].length, c: parseInline(h[2]) }); i++; continue; }
    if (/^\s{0,3}>/.test(l)) {
      const q: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) q.push(lines[i++].replace(/^\s{0,3}>\s?/, ""));
      out.push({ t: "quote", kids: parseBlocks(q) });
      continue;
    }
    if (isTableAt(l, lines[i + 1])) {
      const head = splitRow(l);
      const sep = splitRow(lines[i + 1]);
      const align = sep.map((c) => (/^:-+:$/.test(c) ? "center" : /^-+:$/.test(c) ? "right" : /^:-+$/.test(c) ? "left" : null)) as ("left" | "center" | "right" | null)[];
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        const r = splitRow(lines[i++]);
        rows.push(head.map((_, k) => parseInline(r[k] ?? "")));
      }
      out.push({ t: "table", align: head.map((_, k) => align[k] ?? null), head: head.map((c) => parseInline(c)), rows });
      continue;
    }
    const lm = LIST.exec(l);
    if (lm) { const r = parseList(lines, i, lm); out.push(r.block); i = r.next; continue; }
    const para: string[] = [l.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], lines[i + 1])) para.push(lines[i++].trim());
    out.push({ t: "p", c: parseInline(para.join("\n")) });
  }
  return out;
}

// ---------- HTML rendering (inline CSS only) ----------
export interface MdStyle {
  size: number; line: number; gap: number; text: string; muted: string; link: string; border: string;
  codeBg: string; quoteBg: string; quoteBar: string; quoteText: string; headColor: string; thBg: string;
}
export const defaultMdStyle = (link = "#4338ca", bar = "#9ca3af"): MdStyle => ({
  size: 16, line: 26, gap: 16, text: NEUTRAL.text, muted: NEUTRAL.muted, link, border: NEUTRAL.border, codeBg: NEUTRAL.codeBg,
  quoteBg: NEUTRAL.quoteBg, quoteBar: bar, quoteText: NEUTRAL.quoteText, headColor: "#111827", thBg: "#f3f4f6",
});

export function inlineHtml(nodes: Inline[], st: MdStyle): string {
  return nodes.map((n) => {
    switch (n.t) {
      case "text": return esc(n.v);
      case "br": return "<br>";
      case "code": return `<code class="cc-icode" style="font-family:${MONO};font-size:0.9em;background-color:${st.codeBg};padding:2px 5px;border-radius:4px">${esc(n.v)}</code>`;
      case "strong": return `<strong style="font-weight:700">${inlineHtml(n.c, st)}</strong>`;
      case "em": return `<em style="font-style:italic">${inlineHtml(n.c, st)}</em>`;
      case "del": return `<span style="text-decoration:line-through">${inlineHtml(n.c, st)}</span>`;
      case "link": return `<a href="${esc(n.href)}" target="_blank" rel="noopener noreferrer" class="cc-link" style="color:${st.link};text-decoration:underline">${inlineHtml(n.c, st)}</a>`;
    }
  }).join("");
}

const H_SIZE = [0, 26, 22, 18, 16, 15, 14];

export function blocksHtml(blocks: Block[], st: MdStyle, nested = false): string {
  const last = blocks.length - 1;
  return blocks.map((b, idx) => {
    const mb = nested && idx === last ? 0 : st.gap;
    const base = `font-family:${FONT};font-size:${st.size}px;line-height:${st.line}px;color:${st.text}`;
    switch (b.t) {
      case "p": return `<p dir="auto" class="cc-text" style="margin:0 0 ${mb}px;${base}">${inlineHtml(b.c, st)}</p>`;
      case "h": {
        const sz = Math.round(H_SIZE[b.level] * st.size / 16);
        return `<h${b.level} dir="auto" class="cc-text" style="margin:${idx === 0 ? 0 : 8}px 0 ${Math.round(mb * 0.6)}px;font-family:${FONT};font-size:${sz}px;line-height:${Math.round(sz * 1.3)}px;font-weight:700;color:${st.headColor}">${inlineHtml(b.c, st)}</h${b.level}>`;
      }
      case "list": {
        const tag = b.ordered ? "ol" : "ul";
        const items = b.items.map((it) => `<li dir="auto" class="cc-text" style="margin:0 0 6px;${base}">${inlineHtml(it.c, st)}${it.kids.length ? blocksHtml(it.kids, { ...st, gap: 6 }, true) : ""}</li>`).join("");
        return `<${tag}${b.ordered && b.start !== 1 ? ` start="${b.start}"` : ""} style="margin:0 0 ${mb}px;padding:0 0 0 ${b.ordered ? 26 : 24}px;${base}">${items}</${tag}>`;
      }
      case "quote":
        return `<blockquote class="cc-quote" style="margin:0 0 ${mb}px;padding:10px 16px;border-left:4px solid ${st.quoteBar};background-color:${st.quoteBg};color:${st.quoteText}">${blocksHtml(b.kids, { ...st, text: st.quoteText }, true)}</blockquote>`;
      case "code":
        return `<pre class="cc-code" style="margin:0 0 ${mb}px;padding:12px 14px;background-color:${st.codeBg};border-radius:6px;font-family:${MONO};font-size:13px;line-height:20px;color:${st.text};white-space:pre-wrap;word-wrap:break-word;overflow-wrap:break-word">${esc(b.v)}</pre>`;
      case "hr":
        return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${mb}px"><tr><td class="cc-border" style="border-top:1px solid ${st.border};font-size:0;line-height:0;height:1px">&nbsp;</td></tr></table>`;
      case "table": {
        const cell = (c: Inline[], k: number, th: boolean) => {
          const tag = th ? "th" : "td";
          const al = b.align[k] ?? "left";
          return `<${tag} dir="auto" class="cc-text cc-border${th ? " cc-th" : ""}" align="${al}" style="padding:8px 10px;border-bottom:1px solid ${st.border};font-family:${FONT};font-size:${Math.min(st.size, 15)}px;line-height:22px;color:${st.text};text-align:${al};vertical-align:top;${th ? `background-color:${st.thBg};font-weight:700;` : ""}">${inlineHtml(c, st)}</${tag}>`;
        };
        return `<table class="cc-border" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${mb}px;border-collapse:collapse;border:1px solid ${st.border}"><thead><tr>${b.head.map((c, k) => cell(c, k, true)).join("")}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c, k) => cell(c, k, false)).join("")}</tr>`).join("")}</tbody></table>`;
      }
    }
  }).join("\n");
}

// ---------- plain text ----------
export function inlineText(nodes: Inline[]): string {
  return nodes.map((n) => {
    switch (n.t) {
      case "text": return n.v;
      case "br": return "\n";
      case "code": return `\`${n.v}\``;
      case "strong": return `*${inlineText(n.c)}*`;
      case "em": return `_${inlineText(n.c)}_`;
      case "del": return inlineText(n.c);
      case "link": {
        const t = inlineText(n.c);
        const bare = n.href.replace(/^(mailto|tel):/i, "");
        return t === n.href || t === bare ? bare : `${t} (${bare})`;
      }
    }
  }).join("");
}

export function blocksText(blocks: Block[], indent = ""): string {
  const ind = (s: string) => s.split("\n").map((l) => (l ? indent + l : l)).join("\n");
  return blocks.map((b) => {
    switch (b.t) {
      case "p": return ind(inlineText(b.c));
      case "h": {
        const t = inlineText(b.c);
        return ind(b.level === 1 ? `${t.toUpperCase()}\n${"=".repeat(Math.min([...t].length, 60))}` : b.level === 2 ? `${t}\n${"-".repeat(Math.min([...t].length, 60))}` : t);
      }
      case "list": return b.items.map((it, k) => {
        const mark = b.ordered ? `${b.start + k}. ` : "- ";
        const pad = " ".repeat(mark.length);
        const body = inlineText(it.c).split("\n").map((l, j) => (j ? pad + l : l)).join("\n");
        const kids = it.kids.length ? "\n" + blocksText(it.kids, pad).replace(/\n\n/g, "\n") : "";
        return ind(mark + body + kids);
      }).join("\n");
      case "quote": return blocksText(b.kids).split("\n").map((l) => indent + (l ? "> " + l : ">")).join("\n");
      case "code": return b.v.split("\n").map((l) => indent + "    " + l).join("\n");
      case "hr": return indent + "-".repeat(40);
      case "table": {
        const rows = [b.head.map(inlineText), ...b.rows.map((r) => r.map(inlineText))].map((r) => r.map((c) => c.replace(/\s*\n\s*/g, " ")));
        const w = b.head.map((_, k) => Math.max(...rows.map((r) => [...(r[k] ?? "")].length), 3));
        const pad = (c: string, k: number) => {
          const n = w[k] - [...c].length;
          const a = b.align[k];
          return a === "right" ? " ".repeat(n) + c : a === "center" ? " ".repeat(n >> 1) + c + " ".repeat(n - (n >> 1)) : c + " ".repeat(n);
        };
        const line = (r: string[]) => indent + r.map((c, k) => pad(c, k)).join(" | ").trimEnd();
        return [line(rows[0]), indent + w.map((x) => "-".repeat(x)).join("-+-"), ...rows.slice(1).map(line)].join("\n");
      }
    }
  }).filter((s) => s !== "").join("\n\n");
}
export const markdownToText = (md: string) => blocksText(parseMarkdown(md));
