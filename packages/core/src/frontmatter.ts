/**
 * Tiny, strict YAML-subset frontmatter parser (shared by skills and, later, custom agents).
 *
 * Supported: `key: scalar`, quoted strings, booleans/null/integers, inline lists `[a, b]`, block lists (`- x`),
 * one level of nested `key: value` maps (e.g. `metadata:`), `|` / `>` block scalars, plain multi-line scalars,
 * `# comments`. Everything else (anchors, tags, flow maps, tabs, duplicate keys, `__proto__`) is an error.
 * Pure: never touches the filesystem, never throws anything but FrontmatterError.
 */
export class FrontmatterError extends Error {}

export type FmScalar = string | number | boolean | null;
export type FmValue = FmScalar | FmScalar[] | { [k: string]: FmScalar };

export interface Frontmatter {
  data: Record<string, FmValue>;
  body: string;
}

const MAX_KEYS = 40;
const MAX_LIST = 100;
const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

const indentOf = (l: string) => l.length - l.trimStart().length;
const isBlank = (l: string) => l.trim() === "" || l.trimStart().startsWith("#");

function unquote(raw: string, line: number): string {
  const q = raw[0];
  if (q === "'") {
    if (raw.length < 2 || raw[raw.length - 1] !== "'") throw new FrontmatterError(`line ${line}: unterminated quoted string`);
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw.length < 2 || raw[raw.length - 1] !== '"') throw new FrontmatterError(`line ${line}: unterminated quoted string`);
  const inner = raw.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '"') throw new FrontmatterError(`line ${line}: unescaped quote`);
    if (c !== "\\") { out += c; continue; }
    const n = inner[++i];
    if (n === "n") out += "\n";
    else if (n === "t") out += "\t";
    else if (n === '"' || n === "\\" || n === "/") out += n;
    else throw new FrontmatterError(`line ${line}: unsupported escape \\${n ?? ""}`);
  }
  return out;
}

/** Strip a trailing ` # comment` from an unquoted scalar. */
const stripComment = (s: string) => s.replace(/\s+#.*$/, "").trim();

function scalar(raw: string, line: number): FmScalar {
  const t = raw.trim();
  if (t === "") return "";
  if (t[0] === '"' || t[0] === "'") {
    // quoted: allow a trailing comment after the closing quote
    const q = t[0];
    let end = -1;
    for (let i = 1; i < t.length; i++) {
      if (t[i] === "\\" && q === '"') { i++; continue; }
      if (t[i] === q) { if (q === "'" && t[i + 1] === "'") { i++; continue; } end = i; break; }
    }
    if (end < 0) throw new FrontmatterError(`line ${line}: unterminated quoted string`);
    const rest = t.slice(end + 1).trim();
    if (rest && !rest.startsWith("#")) throw new FrontmatterError(`line ${line}: unexpected text after quoted string`);
    return unquote(t.slice(0, end + 1), line);
  }
  const v = stripComment(t);
  if (/^[&*!|>%@`]/.test(v) && !/^[|>]/.test(v)) throw new FrontmatterError(`line ${line}: unsupported YAML syntax (${v[0]})`);
  if (v.startsWith("{")) throw new FrontmatterError(`line ${line}: flow maps are not supported`);
  if (v === "true" || v === "True") return true;
  if (v === "false" || v === "False") return false;
  if (v === "null" || v === "~") return null;
  if (/^-?\d{1,15}$/.test(v)) return Number(v);
  return v;
}

function flowList(raw: string, line: number): FmScalar[] {
  const t = stripComment(raw);
  if (!t.endsWith("]")) throw new FrontmatterError(`line ${line}: unterminated list`);
  const inner = t.slice(1, -1);
  const items: string[] = [];
  let cur = "";
  let q = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"') cur += inner[++i] ?? "";
      else if (c === q) q = "";
    } else if (c === '"' || c === "'") { q = c; cur += c; }
    else if (c === ",") { items.push(cur); cur = ""; }
    else if (c === "[" || c === "{") throw new FrontmatterError(`line ${line}: nested lists are not supported`);
    else cur += c;
  }
  if (q) throw new FrontmatterError(`line ${line}: unterminated quoted string in list`);
  if (cur.trim() !== "" || items.length) items.push(cur);
  const out = items.filter((x, i) => !(x.trim() === "" && i === items.length - 1)).map((x) => scalar(x, line));
  if (out.length > MAX_LIST) throw new FrontmatterError(`line ${line}: list too long`);
  return out;
}

/** Splits text into [frontmatter lines, body]. Frontmatter must start on the first line with `---`. */
function split(text: string): { fm: string[]; body: string } {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!src.startsWith("---\n") && src !== "---") throw new FrontmatterError("missing frontmatter (file must start with ---)");
  const lines = src.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === "---" || lines[i].trimEnd() === "...") {
      return { fm: lines.slice(1, i), body: lines.slice(i + 1).join("\n").replace(/^\n+/, "") };
    }
  }
  throw new FrontmatterError("unterminated frontmatter (no closing ---)");
}

export function parseFrontmatter(text: string): Frontmatter {
  const { fm, body } = split(text);
  const data: Record<string, FmValue> = Object.create(null);
  let i = 0;
  const n = fm.length;
  while (i < n) {
    const lineNo = i + 2; // 1-based, after the opening ---
    const line = fm[i];
    if (isBlank(line)) { i++; continue; }
    if (/\t/.test(line.slice(0, indentOf(line) + 1)) ) throw new FrontmatterError(`line ${lineNo}: tabs are not allowed for indentation`);
    if (indentOf(line) !== 0) throw new FrontmatterError(`line ${lineNo}: unexpected indentation`);
    const m = /^([^:\s][^:]*?):(?:\s+(.*)|\s*)$/.exec(line);
    if (!m) throw new FrontmatterError(`line ${lineNo}: expected "key: value"`);
    const key = m[1];
    if (!KEY_RE.test(key) || key === "__proto__" || key === "constructor" || key === "prototype") throw new FrontmatterError(`line ${lineNo}: invalid key "${key.slice(0, 40)}"`);
    if (key in data) throw new FrontmatterError(`line ${lineNo}: duplicate key "${key}"`);
    if (Object.keys(data).length >= MAX_KEYS) throw new FrontmatterError("too many frontmatter keys");
    const rest = (m[2] ?? "").trim();
    i++;
    // block scalar
    const bs = /^([|>])([+-]?)\s*(#.*)?$/.exec(rest);
    if (bs) {
      const block: string[] = [];
      while (i < n && (fm[i].trim() === "" || indentOf(fm[i]) > 0)) block.push(fm[i++]);
      const ind = Math.min(...block.filter((l) => l.trim() !== "").map(indentOf), Infinity);
      const body2 = block.map((l) => (l.trim() === "" ? "" : l.slice(Number.isFinite(ind) ? ind : 0)));
      while (body2.length && body2[body2.length - 1] === "") body2.pop();
      data[key] = bs[1] === "|" ? body2.join("\n") : body2.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ").replace(/\n{2,}/g, "\n");
      continue;
    }
    if (rest === "" || rest.startsWith("#")) {
      // block list, nested map, or empty value
      const items: string[] = [];
      while (i < n && (isBlank(fm[i]) || indentOf(fm[i]) > 0)) { if (!isBlank(fm[i])) items.push(fm[i]); i++; }
      if (items.length === 0) { data[key] = null; continue; }
      if (items.every((l) => /^\s*-(\s|$)/.test(l))) {
        const arr = items.map((l) => scalar(l.replace(/^\s*-\s*/, ""), lineNo));
        if (arr.length > MAX_LIST) throw new FrontmatterError(`line ${lineNo}: list too long`);
        data[key] = arr;
        continue;
      }
      const map: Record<string, FmScalar> = Object.create(null);
      for (const l of items) {
        if (/\t/.test(l.slice(0, indentOf(l) + 1))) throw new FrontmatterError(`line ${lineNo}: tabs are not allowed for indentation`);
        const mm = /^\s+([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}):(?:\s+(.*)|\s*)$/.exec(l);
        if (!mm || mm[1] === "__proto__") throw new FrontmatterError(`line ${lineNo}: unsupported nested structure under "${key}"`);
        if (mm[1] in map) throw new FrontmatterError(`line ${lineNo}: duplicate key "${mm[1]}"`);
        const v = (mm[2] ?? "").trim();
        if (v.startsWith("[") || v.startsWith("{")) throw new FrontmatterError(`line ${lineNo}: nested values must be scalars`);
        map[mm[1]] = scalar(v, lineNo);
      }
      data[key] = map;
      continue;
    }
    if (rest.startsWith("[")) { data[key] = flowList(rest, lineNo); continue; }
    // plain scalar, possibly continued on more-indented lines
    let value = scalar(rest, lineNo);
    if (typeof value === "string" && !/^["']/.test(rest)) {
      while (i < n && !isBlank(fm[i]) && indentOf(fm[i]) > 0) { value += " " + stripComment(fm[i].trim()); i++; }
    }
    data[key] = value;
  }
  return { data, body };
}
