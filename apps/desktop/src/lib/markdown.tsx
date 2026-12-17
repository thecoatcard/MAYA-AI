import { createElement, Fragment, memo, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { CodeBlock } from "../components/CodeBlock.js";
import { AlertIcon, CheckCircleIcon, InfoIcon, LightbulbIcon, ShieldAlertIcon } from "../components/Icons.js";
import { MathBlock, MathInline } from "../components/MathView.js";
import { formatChemistry } from "./chemistry.js";
import { MATH_LANGS, matchMath, matchMathBlock } from "./mathDelims.js";
import { notify } from "./workbench/notify.js";

/**
 * Safe markdown renderer. Output is plain React elements: nothing is ever injected as HTML.
 * Supports headings, paragraphs, nested/task lists, GFM tables, quotes, callouts, fenced code,
 * inline code, bold/italic/strike, links (http/https/mailto), https images and rules.
 */
export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "b" | "i" | "del"; c: Inline[] }
  | { t: "a"; href: string; c: Inline[] }
  | { t: "img"; src: string; alt: string }
  | { t: "math"; v: string; display: boolean };

export type Align = "left" | "center" | "right" | null;
export interface ListItem { checked?: boolean; blocks: Block[] }
export type CalloutKind = "note" | "tip" | "warning" | "important" | "caution";
export type BlockBody =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "hr" }
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "quote"; blocks: Block[] }
  | { t: "callout"; kind: CalloutKind; title: Inline[] | null; blocks: Block[] }
  | { t: "code"; lang: string; text: string; closed: boolean; pending?: boolean }
  | { t: "math"; tex: string; closed: boolean }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };
/** `raw` is the source text of the block; used as the memoization key. */
export type Block = BlockBody & { raw: string };

export interface ParseOptions { streaming?: boolean }

/** Only http(s) and mailto links are allowed; everything else (javascript:, data:, ...) is rejected. */
export function safeHref(raw: string): string | null {
  const s = raw.trim();
  return /^(https?:\/\/|mailto:)[^\s<>"'`]+$/i.test(s) ? s : null;
}
/** Images: https only. */
export function safeImageSrc(raw: string): string | null {
  const s = raw.trim();
  return /^https:\/\/[^\s<>"'`]+$/i.test(s) ? s : null;
}

const LINK = /\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/y;
const IMG = /!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/y;
const URL_RE = /https?:\/\/[^\s<>()\[\]"'`]+[^\s<>()\[\]"'`.,;:!?]/y;
const ESCAPABLE = "\\`*_{}[]()#+-.!|~>$";
const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => { if (buf) { out.push({ t: "text", v: buf }); buf = ""; } };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "$" || ch === "\\") {
      const mm = matchMath(src, i);
      if (mm) { flush(); out.push({ t: "math", v: mm.tex, display: mm.display }); i = mm.end; continue; }
    }
    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.includes(src[i + 1]!)) { buf += src[i + 1]; i += 2; continue; }
    if (ch === "`") {
      let n = 1; while (src[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const end = src.indexOf(fence, i + n);
      if (end > i + n) {
        flush();
        let v = src.slice(i + n, end);
        if (n > 1 && v.startsWith(" ") && v.endsWith(" ") && v.trim()) v = v.slice(1, -1);
        out.push({ t: "code", v }); i = end + n; continue;
      }
      buf += fence; i += n; continue;
    } else if (depth < 4 && src.startsWith("**", i)) {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) { flush(); out.push({ t: "b", c: parseInline(src.slice(i + 2, end), depth + 1) }); i = end + 2; continue; }
    } else if (depth < 4 && src.startsWith("~~", i)) {
      const end = src.indexOf("~~", i + 2);
      if (end > i + 2) { flush(); out.push({ t: "del", c: parseInline(src.slice(i + 2, end), depth + 1) }); i = end + 2; continue; }
    } else if (depth < 4 && ch === "*" && src[i + 1] && !/\s/.test(src[i + 1]!)) {
      const end = src.indexOf("*", i + 1);
      if (end > i + 1 && !/\s/.test(src[end - 1]!)) { flush(); out.push({ t: "i", c: parseInline(src.slice(i + 1, end), depth + 1) }); i = end + 1; continue; }
    } else if (depth < 4 && ch === "_" && !isWord(src[i - 1]) && src[i + 1] && !/\s/.test(src[i + 1]!)) {
      let end = src.indexOf("_", i + 1);
      while (end > 0 && (isWord(src[end + 1]) || /\s/.test(src[end - 1]!))) end = src.indexOf("_", end + 1);
      if (end > i + 1) { flush(); out.push({ t: "i", c: parseInline(src.slice(i + 1, end), depth + 1) }); i = end + 1; continue; }
    } else if (ch === "!" && src[i + 1] === "[") {
      IMG.lastIndex = i;
      const m = IMG.exec(src);
      if (m) {
        flush();
        const s = safeImageSrc(m[2]!);
        if (s) out.push({ t: "img", src: s, alt: m[1]! });
        else if (m[1]) out.push({ t: "text", v: m[1] });
        i += m[0].length; continue;
      }
    } else if (ch === "[") {
      LINK.lastIndex = i;
      const m = LINK.exec(src);
      if (m) {
        const href = safeHref(m[2]!);
        flush();
        if (href) out.push({ t: "a", href, c: parseInline(m[1]!, 4) });
        else out.push({ t: "text", v: m[1]! }); // unsafe target: keep the label only
        i += m[0].length; continue;
      }
    } else if (ch === "h" && !isWord(src[i - 1])) {
      URL_RE.lastIndex = i;
      const m = URL_RE.exec(src);
      if (m) { flush(); out.push({ t: "a", href: m[0], c: [{ t: "text", v: m[0] }] }); i += m[0].length; continue; }
    }
    buf += ch; i++;
  }
  flush();
  return out;
}

// ---------- block parsing ----------

const FENCE = /^(\s{0,3})(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LI = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const DELIM = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const CALLOUT = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$/i;
const MAX_DEPTH = 6;

const indentOf = (s: string) => { let n = 0; for (const c of s) { if (c === " ") n++; else if (c === "\t") n += 4; else break; } return n; };

/** Split a table row on unescaped pipes that are outside inline-code spans. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (c === "`") inCode = !inCode;
    if (!inCode && (c === "$" || c === "\\")) { // keep |x| and \| inside math within one cell
      const mm = matchMath(s, i);
      if (mm) { cur += s.slice(i, mm.end).replace(/\\\|/g, "|"); i = mm.end - 1; continue; }
    }
    if (c === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim() || cells.length === 0 || !/\|\s*$/.test(line)) cells.push(cur.trim());
  return cells;
}

function alignOf(cell: string): Align {
  const l = cell.startsWith(":"), r = cell.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : null;
}
const isTableStart = (head: string | undefined, delim: string | undefined) =>
  !!head && !!delim && head.includes("|") && delim.includes("-") && DELIM.test(delim) && (delim.includes("|") || splitRow(head).length > 1) && splitRow(head).length === splitRow(delim).length;

export function parseBlocks(src: string, opts: ParseOptions = {}, depth = 0): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const endsNl = src.endsWith("\n");
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && !lines[lastNonEmpty]!.trim()) lastNonEmpty--;
  const blocks: Block[] = [];
  let para: string[] = [];
  let paraStart = 0;
  const raw = (a: number, b: number) => lines.slice(a, b + 1).join("\n");
  const endPara = (endIdx: number) => {
    if (para.length) { blocks.push({ t: "p", c: parseInline(para.join("\n")), raw: raw(paraStart, endIdx) }); para = []; }
  };
  const add = (b: BlockBody, a: number, z: number) => blocks.push({ ...b, raw: raw(a, z) } as Block);
  const n = lines.length;

  for (let i = 0; i < n; i++) {
    const line = lines[i]!;
    if (depth >= MAX_DEPTH) { if (!line.trim()) { endPara(i - 1); continue; } if (!para.length) paraStart = i; para.push(line); continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      endPara(i - 1);
      const start = i, mark = fence[2]!, indent = fence[1]!.length;
      const close = new RegExp(`^\\s{0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < n && !close.test(lines[i]!)) { body.push(lines[i]!.replace(new RegExp(`^ {0,${indent}}`), "")); i++; }
      const closed = i < n; // unclosed fence (streaming): runs to the end
      if (MATH_LANGS.has((fence[3] ?? "").toLowerCase())) { add({ t: "math", tex: body.join("\n").trim(), closed }, start, Math.min(i, n - 1)); continue; }
      add({ t: "code", lang: fence[3] ?? "", text: body.join("\n"), closed, pending: !closed && opts.streaming ? true : undefined }, start, Math.min(i, n - 1));
      continue;
    }

    // Display math block ($$ ... $$ / \[ ... \]); while streaming an unclosed one is a pending placeholder.
    const mb = matchMathBlock(lines, i);
    if (mb && (mb.closed || opts.streaming)) { endPara(i - 1); add({ t: "math", tex: mb.tex, closed: mb.closed }, i, mb.endLine); i = mb.endLine; continue; }

    // Streaming: a trailing table-ish line is held back until its line ends / table is complete.
    if (opts.streaming && i === lastNonEmpty && /^\s*\|/.test(line) && !isTableStart(line, lines[i + 1])) { while (para.length && /^\s*\|/.test(para[para.length - 1]!)) para.pop(); endPara(i - 1); break; }

    if (isTableStart(line, lines[i + 1])) {
      endPara(i - 1);
      const start = i;
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]!).map(alignOf);
      const rows: Inline[][][] = [];
      let j = i + 2;
      while (j < n && lines[j]!.trim() && lines[j]!.includes("|")) {
        if (opts.streaming && j === n - 1 && !endsNl) break; // incomplete last row
        const cells = splitRow(lines[j]!);
        rows.push(head.map((_, k) => parseInline(cells[k] ?? "", 1)));
        j++;
      }
      add({ t: "table", align, head: head.map((h) => parseInline(h, 1)), rows }, start, j - 1);
      i = j - 1;
      continue;
    }

    const h = HEADING.exec(line);
    if (h) { endPara(i - 1); add({ t: "h", level: h[1]!.length, c: parseInline(h[2]!) }, i, i); continue; }
    if (HR.test(line)) { endPara(i - 1); add({ t: "hr" }, i, i); continue; }

    const li = LI.exec(line);
    if (li) {
      endPara(i - 1);
      const start = i;
      const base = indentOf(li[1]!);
      const ordered = /\d/.test(li[2]!);
      const startNum = ordered ? parseInt(li[2]!, 10) : 1;
      const items: ListItem[] = [];
      let k = i;
      while (k < n) {
        const m = LI.exec(lines[k]!)!;
        const body: string[] = [m[3]!];
        let j = k + 1;
        while (j < n) {
          const l = lines[j]!;
          if (!l.trim()) {
            let q = j + 1; while (q < n && !lines[q]!.trim()) q++;
            if (q < n && (indentOf(lines[q]!) > base || (LI.test(lines[q]!) && indentOf(lines[q]!) === base))) { body.push(""); j++; continue; }
            break;
          }
          const ind = indentOf(l);
          if (ind > base) { body.push(l); j++; continue; }
          break;
        }
        while (body.length && !body[body.length - 1]) body.pop();
        // dedent the nested part by its minimum indent
        const rest = body.slice(1).filter((x) => x.trim());
        const cut = rest.length ? Math.min(...rest.map(indentOf)) : 0;
        const text = [body[0]!, ...body.slice(1).map((x) => (x.trim() ? x.replace(new RegExp(`^(?: {0,${cut}}|\\t)`), "") : ""))].join("\n");
        let checked: boolean | undefined;
        const task = /^\[([ xX])\](?:\s+([\s\S]*))?$/.exec(text);
        let content = text;
        if (task) { checked = task[1] !== " "; content = task[2] ?? ""; }
        items.push({ checked, blocks: parseBlocks(content, opts, depth + 1) });
        k = j;
        // next sibling?
        const nx = k < n ? LI.exec(lines[k]!) : null;
        if (!nx || indentOf(nx[1]!) !== base || /\d/.test(nx[2]!) !== ordered) {
          // allow a blank line between siblings
          let q = k; while (q < n && !lines[q]!.trim()) q++;
          const nx2 = q < n ? LI.exec(lines[q]!) : null;
          if (nx2 && q > k && indentOf(nx2[1]!) === base && /\d/.test(nx2[2]!) === ordered) { k = q; continue; }
          break;
        }
      }
      add({ t: "list", ordered, start: startNum, items }, start, k - 1);
      i = k - 1;
      continue;
    }

    const q = QUOTE.exec(line);
    if (q) {
      endPara(i - 1);
      const start = i;
      const qs = [q[1]!];
      while (i + 1 < n && QUOTE.test(lines[i + 1]!)) qs.push(QUOTE.exec(lines[++i]!)![1]!);
      const co = CALLOUT.exec(qs[0]!);
      if (co) {
        const rest = qs.slice(1);
        add({ t: "callout", kind: co[1]!.toLowerCase() as CalloutKind, title: co[2] ? parseInline(co[2]) : null, blocks: parseBlocks(rest.join("\n"), opts, depth + 1) }, start, i);
      } else add({ t: "quote", blocks: parseBlocks(qs.join("\n"), opts, depth + 1) }, start, i);
      continue;
    }

    if (!line.trim()) { endPara(i - 1); continue; }
    if (!para.length) paraStart = i;
    para.push(line);
  }
  endPara(Math.min(n - 1, lastNonEmpty));
  return blocks;
}

// ---------- rendering ----------

const PATH_EXT = /\.(?:tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|html?|ya?ml|toml|py|rs|go|java|kt|c|h|cpp|cs|sh|ps1|sql|txt|log|env|lock|pdf|docx?|xlsx?|pptx?|png|jpe?g|svg|gif|csv)$/i;
/** True for inline code that looks like a file system path. */
export function looksLikePath(s: string): boolean {
  if (s.length > 160 || /\s/.test(s) || /[(){}<>$=;,'"]/.test(s)) return false;
  if (/^(?:[A-Za-z]:)?(?:[\\/]|\.{1,2}[\\/]|~[\\/])?[\w@.+-]+(?:[\\/][\w@.+-]+)+[\\/]?$/.test(s)) return /[\\/]/.test(s) && (PATH_EXT.test(s) || /[\\/]$/.test(s) || /^(?:[A-Za-z]:|\.{0,2}[\\/]|~[\\/])/.test(s));
  return /^[\w@.+-]+$/.test(s) && PATH_EXT.test(s) && !/^\d/.test(s);
}

/** Open links externally when the desktop shell offers a handler; otherwise let the browser open a new tab. */
export function onLinkClick(e: MouseEvent<HTMLAnchorElement>, href: string) {
  const open = typeof window !== "undefined" ? window.coatcard?.openExternal : undefined;
  if (open) {
    e.preventDefault();
    void Promise.resolve().then(() => open(href)).catch(() => {
      notify.push({ text: "Could not open that link. Try opening it again or copy its address.", tone: "error", key: "markdown-link-open" });
    });
  }
}

/** Plain text with conservative chemical-formula formatting (sub/superscripts); links and code are never touched. */
function renderText(v: string, chem: boolean): ReactNode {
  if (!chem) return v;
  const segs = formatChemistry(v);
  if (segs.length === 1 && segs[0]!.t === "text") return v;
  return segs.map((s, k) => s.t === "text" ? createElement(Fragment, { key: k }, s.v) : createElement(s.t, { key: k, className: "md-chem" }, s.v));
}

const renderInline = (nodes: Inline[], chem = true): ReactNode =>
  nodes.map((n, i) => {
    switch (n.t) {
      case "math": return createElement(MathInline, { key: i, tex: n.v, display: n.display });
      case "text": return createElement(Fragment, { key: i }, renderText(n.v, chem));
      case "code": return createElement("code", { key: i, className: looksLikePath(n.v) ? "md-code md-path" : "md-code" }, n.v);
      case "b": return createElement("strong", { key: i }, renderInline(n.c));
      case "i": return createElement("em", { key: i }, renderInline(n.c));
      case "del": return createElement("del", { key: i }, renderInline(n.c));
      case "img": return createElement("img", { key: i, className: "md-img", src: n.src, alt: n.alt, loading: "lazy", decoding: "async", referrerPolicy: "no-referrer" });
      case "a": return createElement("a", { key: i, href: n.href, target: "_blank", rel: "noreferrer noopener", onClick: (e: MouseEvent<HTMLAnchorElement>) => onLinkClick(e, n.href) }, renderInline(n.c, false));
    }
  });

const CALLOUT_META: Record<CalloutKind, { label: string; Icon: typeof InfoIcon }> = {
  note: { label: "Note", Icon: InfoIcon },
  tip: { label: "Tip", Icon: LightbulbIcon },
  important: { label: "Important", Icon: AlertIcon },
  warning: { label: "Warning", Icon: AlertIcon },
  caution: { label: "Caution", Icon: ShieldAlertIcon },
};

function renderBlocks(blocks: Block[]): ReactNode { return blocks.map((b, i) => createElement(Fragment, { key: i }, renderBlock(b))); }

function renderListItem(it: ListItem, j: number): ReactNode {
  const [first, ...rest] = it.blocks;
  const tight = first?.t === "p";
  const task = it.checked !== undefined;
  return createElement("li", { key: j, className: task ? `md-task${it.checked ? " done" : ""}` : undefined },
    task && createElement("span", { className: "md-check", role: "img", "aria-label": it.checked ? "done" : "not done" }, it.checked ? createElement(CheckCircleIcon, { size: 14 }) : null),
    createElement("div", { className: "md-li" }, tight ? renderInline((first as Extract<Block, { t: "p" }>).c) : first ? renderBlock(first) : null, renderBlocks(rest)));
}

export function MarkdownTable({ b }: { b: Extract<Block, { t: "table" }> }) {
  const wrapper = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const node = wrapper.current, content = table.current;
    if (!node || !content) return;
    const measure = () => setOverflow(node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1);
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      observer.observe(content);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [b.raw]);
  const header = b.head.map(c => c.map(node => "v" in node ? node.v : "").join("").trim()).find(Boolean)?.slice(0, 64);
  return createElement("div", { ref: wrapper, className: "md-table-wrap", tabIndex: overflow ? 0 : undefined,
    role: overflow ? "region" : undefined, "aria-label": overflow ? (header ? `Scrollable table: ${header}` : "Scrollable table") : undefined },
    createElement("table", { ref: table, className: "md-table" },
      createElement("thead", null, createElement("tr", null, b.head.map((c, k) => createElement("th", { key: k, scope: "col", className: b.align[k] ? `al-${b.align[k]}` : undefined }, renderInline(c))))),
      createElement("tbody", null, b.rows.map((r, ri) => createElement("tr", { key: ri }, r.map((c, k) => createElement("td", { key: k, className: b.align[k] ? `al-${b.align[k]}` : undefined }, renderInline(c))))))));
}

function renderBlock(b: Block): ReactNode {
  switch (b.t) {
    case "p": return createElement("p", null, renderInline(b.c));
    case "h": return createElement(`h${Math.min(5, b.level + 1)}` as "h2", { className: `md-h md-h${b.level}` }, renderInline(b.c));
    case "hr": return createElement("hr", { className: "md-hr" });
    case "list": return createElement(b.ordered ? "ol" : "ul", { className: b.items.some((x) => x.checked !== undefined) ? "md-tasks" : undefined, start: b.ordered && b.start !== 1 ? b.start : undefined }, b.items.map(renderListItem));
    case "quote": return createElement("blockquote", null, renderBlocks(b.blocks));
    case "callout": {
      const m = CALLOUT_META[b.kind];
      return createElement("div", { className: `md-callout md-callout-${b.kind}`, role: "note" },
        createElement("div", { className: "md-callout-title" }, createElement(m.Icon, { size: 16 }), b.title ? renderInline(b.title) : m.label),
        b.blocks.length ? createElement("div", { className: "md-callout-body" }, renderBlocks(b.blocks)) : null);
    }
    case "code": return createElement(CodeBlock, { lang: b.lang, code: b.text, closed: b.closed, pending: b.pending });
    case "math": return createElement(MathBlock, { tex: b.tex, pending: !b.closed });
    case "table": return createElement(MarkdownTable, { b });
  }
}

/** Memoized per top-level block: only blocks whose source changed re-render while streaming. */
export const MdBlock = memo(function MdBlock({ b }: { b: Block }) { return renderBlock(b); },
  (a, c) => a.b.raw === c.b.raw && a.b.t === c.b.t &&
    ((a.b.t !== "code" && a.b.t !== "math") || a.b.closed === (c.b as typeof a.b).closed) &&
    (a.b.t !== "code" || a.b.pending === (c.b as typeof a.b).pending));

export const Markdown = memo(function Markdown({ text, className, streaming }: { text: string; className?: string; streaming?: boolean }) {
  const blocks = useMemo(() => parseBlocks(text, { streaming }), [text, streaming]);
  return createElement("div", { className: `md ${className ?? ""}`.trim() }, blocks.map((b, i) => createElement(MdBlock, { key: i, b })));
});
