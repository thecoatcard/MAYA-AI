/**
 * Pure math-delimiter recognition for the markdown renderer (no KaTeX involved).
 * Supported: `$...$`, `\(...\)`, `$$...$$`, `\[...\]` and a bare `\ce{...}`.
 * `$` follows pandoc's rules so currency ("$5 and $10") and shell variables ("$HOME/$USER") stay text.
 */
export interface MathMatch { end: number; tex: string; display: boolean }

const MAX_LEN = 4000;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isDigit = (c: string | undefined) => !!c && c >= "0" && c <= "9";
const isAlnum = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
const hasBlankLine = (s: string) => /\n[ \t]*\n/.test(s);

/** Index of the next unescaped occurrence of `close` at or after `from`, or -1. */
function findClose(src: string, from: number, close: string, limit = MAX_LEN): number {
  const stop = Math.min(src.length, from + limit);
  for (let j = from; j < stop; j++) {
    if (src.startsWith(close, j)) return j;
    if (src[j] === "\\") j++;
  }
  return -1;
}

/** Balanced `{...}` starting at `open` (index of "{"); returns index after the matching brace or -1. */
function balanced(src: string, open: number): number {
  let depth = 0;
  const stop = Math.min(src.length, open + 600);
  for (let j = open; j < stop; j++) {
    const c = src[j];
    if (c === "\\") { j++; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return j + 1; }
    else if (c === "\n") return -1;
  }
  return -1;
}

/** Try to read a math span that starts exactly at `i`. Returns null when `src[i]` does not open math. */
export function matchMath(src: string, i: number): MathMatch | null {
  const c = src[i];
  if (c === "\\") {
    const n = src[i + 1];
    if (n === "(" || n === "[") {
      const close = n === "(" ? "\\)" : "\\]";
      const end = findClose(src, i + 2, close);
      if (end < 0) return null;
      const tex = src.slice(i + 2, end);
      if (!tex.trim() || hasBlankLine(tex)) return null;
      return { end: end + 2, tex: tex.trim(), display: n === "[" };
    }
    if (src.startsWith("\\ce{", i) && !isAlnum(src[i - 1])) {
      const e = balanced(src, i + 3);
      if (e > 0) return { end: e, tex: src.slice(i, e), display: false };
    }
    return null;
  }
  if (c !== "$") return null;
  if (src[i - 1] === "\\") return null;
  if (src[i + 1] === "$") {
    const end = findClose(src, i + 2, "$$");
    if (end < 0) return null;
    const tex = src.slice(i + 2, end);
    if (!tex.trim() || hasBlankLine(tex)) return null;
    return { end: end + 2, tex: tex.trim(), display: true };
  }
  // Single `$`: opening must be followed by a non-space; closing must not follow a space nor precede a digit/letter.
  if (isSpace(src[i + 1]) || src[i + 1] === undefined) return null;
  if (isAlnum(src[i - 1])) return null; // "US$5", "a$b"
  const stop = Math.min(src.length, i + 1 + MAX_LEN);
  for (let j = i + 1; j < stop; j++) {
    const ch = src[j];
    if (ch === "\\") { j++; continue; }
    if (ch === "\n" && hasBlankLine(src.slice(j, j + 3))) return null;
    if (ch !== "$") continue;
    if (src[j + 1] === "$") return null; // "$a $$b$$": do not guess
    if (isSpace(src[j - 1]) || isAlnum(src[j + 1])) {
      // Cannot close here; a later `$` might, unless this one is clearly an opener (preceded by space).
      if (isSpace(src[j - 1])) return null;
      continue;
    }
    const tex = src.slice(i + 1, j);
    if (!tex.trim() || hasBlankLine(tex)) return null;
    if (/^[\d\s.,]+$/.test(tex)) return null; // "$5$" / "$1,000$" are money, not math
    if (/^[A-Z_][A-Z0-9_]+\b/.test(tex) && !/[\\^_{}=+]/.test(tex)) return null; // $HOME, $PATH/$USER
    return { end: j + 1, tex, display: false };
  }
  return null;
}

export interface BlockMath { tex: string; closed: boolean; endLine: number }

/**
 * Detect a display-math block starting at lines[i]: a line opening with `$$` or `\[`.
 * Returns null when the opener line is not a block opener or the closer is followed by prose.
 * An unclosed block runs to the end of the text (`closed: false`), used for streaming placeholders.
 */
export function matchMathBlock(lines: string[], i: number): BlockMath | null {
  const first = lines[i]!;
  const m = /^\s{0,3}(\$\$|\\\[)(.*)$/.exec(first);
  if (!m) return null;
  const open = m[1]!, close = open === "$$" ? "$$" : "\\]";
  const body: string[] = [];
  let rest = m[2]!;
  for (let k = i; k < Math.min(lines.length, i + 200); k++) {
    if (k > i) rest = lines[k]!;
    const at = findClose(rest, 0, close, rest.length);
    if (at >= 0) {
      if (rest.slice(at + close.length).trim()) return null; // prose after the closer: leave to the inline rule
      body.push(rest.slice(0, at));
      const tex = body.join("\n").trim();
      return tex ? { tex, closed: true, endLine: k } : null;
    }
    body.push(rest);
  }
  if (lines.length - i <= 200) return { tex: body.join("\n").trim(), closed: false, endLine: lines.length - 1 };
  return null;
}

/** Languages whose fenced blocks are display math. */
export const MATH_LANGS = new Set(["latex", "math", "tex", "katex"]);
