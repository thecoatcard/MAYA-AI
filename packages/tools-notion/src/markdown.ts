/** Markdown <-> Notion block converters. Blocks are loosely typed on purpose. */
export const MAX_RICH_TEXT = 2000;
export const MAX_BLOCKS_PER_APPEND = 100;

export type Block = Record<string, any>;

/** Split text into pieces of at most `max` chars. */
export function chunkText(text: string, max = MAX_RICH_TEXT): string[] {
  if (text.length === 0) return [""];
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("Invalid rich-text chunk size");
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + max, text.length);
    const high = text.charCodeAt(end - 1), low = text.charCodeAt(end);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end--;
    if (end === i) throw new RangeError("Chunk size cannot fit a Unicode code point");
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

interface Seg { text: string; bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; href?: string }

/** Parse a small inline-markdown subset: **bold**, *italic*, _italic_, `code`, ~~strike~~, [text](url). */
export function parseInline(src: string): Seg[] {
  const out: Seg[] = [];
  const re = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])|(?<![\w_])_([^_\s][^_\n]*?)_(?![\w_])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ text: src.slice(last, m.index) });
    if (m[1] != null) out.push({ text: m[1], href: m[2] });
    else if (m[3] != null) out.push({ text: m[3], code: true });
    else if (m[4] != null) out.push({ text: m[4], bold: true });
    else if (m[5] != null) out.push({ text: m[5], strike: true });
    else out.push({ text: (m[6] ?? m[7])!, italic: true });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out;
}

export function richText(text: string): Block[] {
  const segs = parseInline(text);
  if (!segs.length) return [{ type: "text", text: { content: "" } }];
  const out: Block[] = [];
  for (const sg of segs) {
    for (const content of chunkText(sg.text)) {
      const item: Block = { type: "text", text: { content, ...(sg.href ? { link: { url: sg.href } } : {}) } };
      if (sg.bold || sg.italic || sg.code || sg.strike) item.annotations = { bold: !!sg.bold, italic: !!sg.italic, code: !!sg.code, strikethrough: !!sg.strike };
      out.push(item);
    }
  }
  return out;
}

function block(type: string, text: string, extra: Block = {}): Block {
  return { object: "block", type, [type]: { rich_text: richText(text), ...extra } };
}

function parseTableRow(line: string): string[] | undefined {
  const s = line.trim();
  if (!s.includes("|")) return;
  const cells: string[] = [];
  let cell = "", pipes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") { cell += "|"; i++; }
    else if (ch === "|") { pipes++; cells.push(cell.trim()); cell = ""; }
    else cell += ch;
  }
  cells.push(cell.trim());
  if (!pipes) return;
  if (s.startsWith("|")) cells.shift();
  if (/([^\\]|^)\|$/.test(s)) cells.pop();
  return cells.length ? cells : undefined;
}

function tableBlock(rows: string[][]): Block {
  return { object: "block", type: "table", table: {
    table_width: rows[0]!.length, has_column_header: true, has_row_header: false,
    children: rows.map((r) => ({ object: "block", type: "table_row", table_row: { cells: r.map(richText) } })),
  } };
}

export function markdownToBlocks(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  const list: { indent: number; block: Block }[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push(block("paragraph", para.join("\n")));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(line);
    if (fence) {
      flush(); list.length = 0;
      const code: string[] = [];
      const end = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      i++;
      while (i < lines.length && !end.test(lines[i]!)) code.push(lines[i++]!);
      blocks.push({ object: "block", type: "code", code: { rich_text: chunkText(code.join("\n")).map((content) => ({ type: "text", text: { content } })), language: fence[2] || "plain text" } });
      continue;
    }
    const header = parseTableRow(line);
    const separator = i + 1 < lines.length && header ? parseTableRow(lines[i + 1]!) : undefined;
    if (header && separator && header.length === separator.length && separator.every((x) => /^:?-{3,}:?$/.test(x))) {
      flush(); list.length = 0;
      const rows = [header];
      i += 2;
      for (; i < lines.length; i++) {
        const row = parseTableRow(lines[i]!);
        if (!row || row.length !== header.length) break; // keep ragged text outside the structured table
        rows.push(row);
      }
      i--;
      blocks.push(tableBlock(rows));
      continue;
    }
    const item = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      const width = [...item[1]!].reduce((n, ch) => n + (ch === "\t" ? 4 - n % 4 : 1), 0);
      while (list.length && list.at(-1)!.indent >= width) list.pop();
      const text = item[3]!;
      const todo = /^\[([ xX])\]\s+(.*)$/.exec(text);
      const next = todo && !/^\d/.test(item[2]!) ? block("to_do", todo[2]!, { checked: todo[1] !== " " })
        : block(/^\d/.test(item[2]!) ? "numbered_list_item" : "bulleted_list_item", text);
      const parent = list.at(-1)?.block;
      if (parent) (parent[parent.type].children ??= []).push(next);
      else blocks.push(next);
      list.push({ indent: width, block: next });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    list.length = 0;
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      flush();
      blocks.push(block(`heading_${Math.min(m[1]!.length, 3)}`, m[2]!));
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      blocks.push({ object: "block", type: "divider", divider: {} });
    } else if ((m = /^>\s?(.*)$/.exec(line))) {
      flush();
      blocks.push(block("quote", m[1]!));
    } else para.push(line);
  }
  flush();
  return blocks;
}

/** Group blocks into batches respecting Notion's 100-block append limit. */
export function chunkBlocks<T>(blocks: T[], max = MAX_BLOCKS_PER_APPEND): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < blocks.length; i += max) out.push(blocks.slice(i, i + max));
  return out;
}

const plain = (arr: any[] | undefined) => (arr ?? []).map((t) => t.plain_text ?? t.text?.content ?? "").join("");

/** Apply Notion annotations/links to a rich_text array and return markdown. */
function rt(arr: any[] | undefined): string {
  return (arr ?? []).map((t) => {
    let s: string = t.plain_text ?? t.text?.content ?? "";
    if (t.type === "equation" && t.equation?.expression) s = `$${t.equation.expression}$`;
    if (!s) return "";
    const a = t.annotations ?? {};
    const lead = /^\s*/.exec(s)![0];
    const trail = /\s*$/.exec(s)![0];
    let core = s.trim();
    if (!core) return s;
    if (a.code) core = "`" + core + "`";
    if (a.bold) core = `**${core}**`;
    if (a.italic) core = `*${core}*`;
    if (a.strikethrough) core = `~~${core}~~`;
    const href = t.href ?? t.text?.link?.url;
    if (href) core = `[${core}](${href})`;
    return lead + core + trail;
  }).join("");
}

const indent = (s: string, pad: string) => s.split("\n").map((l) => (l ? pad + l : l)).join("\n");

/** Render Notion blocks (nested content may be supplied in a `children` array) as markdown. */
export function blocksToMarkdown(blocks: Block[]): string {
  const out: string[] = [];
  let n = 0;
  for (const b of blocks) {
    const d = b[b.type] ?? {};
    const t = rt(d.rich_text);
    n = b.type === "numbered_list_item" ? n + 1 : 0;
    const kids: Block[] = b.children ?? d.children ?? [];
    const sub = () => (kids.length ? "\n" + indent(blocksToMarkdown(kids), "  ") : "");
    switch (b.type) {
      case "heading_1": case "heading_2": case "heading_3": {
        const h = "#".repeat(Number(b.type.slice(-1))) + " " + t;
        out.push(kids.length ? `${h}\n${blocksToMarkdown(kids)}` : h);
        break;
      }
      case "bulleted_list_item": out.push(`- ${t}${sub()}`); break;
      case "numbered_list_item": out.push(`${n}. ${t}${sub()}`); break;
      case "to_do": out.push(`- [${d.checked ? "x" : " "}] ${t}${sub()}`); break;
      case "toggle": out.push(`- > ${t}${sub()}`); break;
      case "code": {
        const body = plain(d.rich_text);
        const runs = body.match(/`+/g) ?? [];
        const fence = "`".repeat(runs.reduce((max, run) => Math.max(max, run.length + 1), 3));
        out.push(fence + (d.language === "plain text" ? "" : d.language ?? "") + "\n" + body + "\n" + fence);
        break;
      }
      case "quote": out.push(`> ${t.split("\n").join("\n> ")}${kids.length ? "\n" + indent(blocksToMarkdown(kids), "> ") : ""}`); break;
      case "callout": out.push(`> ${d.icon?.emoji ? d.icon.emoji + " " : ""}${t}${kids.length ? "\n" + indent(blocksToMarkdown(kids), "> ") : ""}`); break;
      case "divider": out.push("---"); break;
      case "equation": out.push(`$$${d.expression ?? ""}$$`); break;
      case "bookmark": case "embed": case "link_preview": out.push(`[${d.url ?? ""}](${d.url ?? ""})`); break;
      case "image": case "file": case "pdf": case "video": case "audio": {
        const url = d.external?.url ?? d.file?.url ?? "";
        const cap = rt(d.caption);
        out.push(b.type === "image" ? `![${cap}](${url})` : `[${b.type}${cap ? ": " + cap : ""}](${url})`);
        break;
      }
      case "child_page": out.push(`[page: ${d.title ?? ""}] (id: ${b.id})`); break;
      case "child_database": out.push(`[database: ${d.title ?? ""}] (id: ${b.id})`); break;
      case "link_to_page": out.push(`[link to ${d.type}: ${d[d.type] ?? ""}]`); break;
      case "table": {
        const rows = kids
          .filter((k) => k.type === "table_row")
          .map((k) => (k.table_row?.cells ?? []).map((c: any[]) => rt(c).replace(/\|/g, "\\|").replace(/\n/g, " ")));
        if (rows.length) {
          const w = Math.max(...rows.map((r: string[]) => r.length));
          const line = (r: string[]) => `| ${Array.from({ length: w }, (_, i) => r[i] ?? "").join(" | ")} |`;
          if (d.has_column_header === true) out.push([line(rows[0]!), `|${" --- |".repeat(w)}`, ...rows.slice(1).map(line)].join("\n"));
          else {
            // GFM tables force a header row; HTML preserves all records as body rows.
            const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\\\|/g, "|");
            const body = rows.map((r: string[]) => `<tr>${Array.from({ length: w }, (_, i) => `<td>${escape(r[i] ?? "")}</td>`).join("")}</tr>`);
            out.push(["<table><tbody>", ...body, "</tbody></table>"].join("\n"));
          }
        }
        break;
      }
      case "column_list": case "column": case "synced_block": case "template": if (kids.length) out.push(blocksToMarkdown(kids)); break;
      case "table_row": break;
      default: if (t) out.push(t + sub());
    }
  }
  return out.join("\n");
}
