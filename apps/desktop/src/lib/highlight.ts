/** Tiny tokenizer-based syntax highlighter. Pure: returns tokens, never HTML. */
export type TokClass = "k" | "s" | "c" | "n" | "f" | "t" | "a" | "v" | "p" | "add" | "del" | "h" | "m";
export interface Token { c: TokClass | null; v: string }

interface Lang {
  rules: [TokClass | null, RegExp][];
  /** Identifier classification (keywords/builtins/types). */
  words?: RegExp;
  keywords?: Set<string>;
  literals?: Set<string>;
  ci?: boolean;
  fnCall?: boolean;
}

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
const y = (re: RegExp) => new RegExp(re.source, re.flags.replace("y", "") + "y");

const NUM = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*\.?\d*(?:[eE][+-]?\d+)?)n?\b/;
const SLASH_COMMENTS: [TokClass, RegExp][] = [["c", /\/\/[^\n]*/], ["c", /\/\*[\s\S]*?(?:\*\/|$)/]];
const HASH_COMMENT: [TokClass, RegExp] = ["c", /#[^\n]*/];
const DQ: [TokClass, RegExp] = ["s", /"(?:\\[\s\S]|[^"\\\n])*(?:"|$)/];
const SQ: [TokClass, RegExp] = ["s", /'(?:\\[\s\S]|[^'\\\n])*(?:'|$)/];
const WORD = /[A-Za-z_$][\w$]*/;

const JS: Lang = {
  rules: [...SLASH_COMMENTS, ["s", /`(?:\\[\s\S]|[^`\\])*(?:`|$)/], DQ, SQ, ["n", NUM], ["m", /@[A-Za-z_]\w*/]],
  words: WORD, fnCall: true,
  keywords: set("break case catch class const continue debugger default delete do else enum export extends finally for from function if implements import in instanceof interface let new of package private protected public readonly return static super switch this throw try typeof var void while with yield async await as is keyof satisfies declare namespace abstract type infer"),
  literals: set("true false null undefined NaN Infinity"),
};

const PY: Lang = {
  rules: [HASH_COMMENT, ["s", /(?:[rRbBfFuU]{0,2})(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))/], ["s", /(?:[rRbBfFuU]{0,2})"(?:\\[\s\S]|[^"\\\n])*(?:"|$)/], ["s", /(?:[rRbBfFuU]{0,2})'(?:\\[\s\S]|[^'\\\n])*(?:'|$)/], ["n", NUM], ["m", /@[A-Za-z_][\w.]*/]],
  words: WORD, fnCall: true,
  keywords: set("and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self cls print"),
  literals: set("True False None"),
};

const SH: Lang = {
  rules: [HASH_COMMENT, DQ, SQ, ["v", /\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[?#@*!$0-9])/], ["a", /(?<=\s|^)--?[A-Za-z][\w-]*/], ["n", /\b\d+\b/]],
  words: /[A-Za-z_][\w-]*/,
  keywords: set("if then else elif fi for while until do done case esac in function select return exit export local readonly source alias unset set shift trap eval exec sudo"),
  literals: set("true false"),
};

const PS: Lang = {
  rules: [HASH_COMMENT, ["c", /<#[\s\S]*?(?:#>|$)/], DQ, SQ, ["v", /\$(?:\{[^}\n]*\}|[A-Za-z_:][\w:]*|[?^$_])/], ["a", /(?<=\s|^)-[A-Za-z][\w]*/], ["f", /\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/], ["n", /\b\d+\b/]],
  words: /[A-Za-z_][\w]*/, ci: true,
  keywords: set("if elseif else switch foreach for while do until function filter param begin process end return break continue throw try catch finally in exit class using trap"),
  literals: set("true false null"),
};

const JSON_L: Lang = {
  rules: [["a", /"(?:\\[\s\S]|[^"\\\n])*"(?=\s*:)/], DQ, ["n", /-?\d+\.?\d*(?:[eE][+-]?\d+)?/], ["k", /\b(?:true|false|null)\b/]],
};

const SQL: Lang = {
  rules: [["c", /--[^\n]*/], ["c", /\/\*[\s\S]*?(?:\*\/|$)/], SQ, ["s", /"[^"\n]*"/], ["n", /\b\d+\.?\d*\b/]],
  words: WORD, ci: true, fnCall: true,
  keywords: set("select from where and or not in is null as join left right inner outer full cross on group by order having limit offset insert into values update set delete create table alter drop index view primary key foreign references default unique constraint distinct union all case when then else end exists between like ilike asc desc with returning begin commit rollback if cascade truncate add column"),
  literals: set("true false"),
};

const YAML: Lang = {
  rules: [HASH_COMMENT, ["a", /[\w.\-/ ]+(?=\s*:(?:\s|$))/], DQ, SQ, ["m", /[&*][\w-]+/], ["n", /-?\b\d+\.?\d*\b/], ["p", /^\s*-(?=\s)/m]],
  words: /[A-Za-z_]\w*/,
  literals: set("true false null yes no on off ~"),
};

const CSS: Lang = {
  rules: [["c", /\/\*[\s\S]*?(?:\*\/|$)/], DQ, SQ, ["m", /@[\w-]+/], ["v", /--[\w-]+/], ["n", /#[\da-fA-F]{3,8}\b|-?\d*\.?\d+(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?/], ["a", /[a-z-]+(?=\s*:)/], ["t", /[.#][A-Za-z_][\w-]*/]],
  words: /[A-Za-z_][\w-]*/, fnCall: true,
};

const HTML: Lang = {
  rules: [["c", /<!--[\s\S]*?(?:-->|$)/], ["t", /<\/?[A-Za-z][\w:-]*/], ["t", /\/?>/], ["a", /[A-Za-z_:][\w:.-]*(?=\s*=)/], DQ, SQ, ["m", /&[#\w]+;/]],
};

const MD: Lang = {
  rules: [["k", /^#{1,6}\s[^\n]*/m], ["c", /^\s*>[^\n]*/m], ["s", /```[^\n]*/], ["f", /`[^`\n]+`/], ["t", /\*\*[^*\n]+\*\*/], ["a", /\[[^\]\n]+\]\([^)\n]*\)/], ["p", /^\s*(?:[-*+]|\d+[.)])\s/m]],
};

const DIFF: Lang = {
  rules: [["h", /^(?:diff |index |---|\+\+\+)[^\n]*/m], ["m", /^@@[^\n]*/m], ["add", /^\+[^\n]*/m], ["del", /^-[^\n]*/m]],
};

const ALIAS: Record<string, Lang> = {
  js: JS, javascript: JS, jsx: JS, mjs: JS, cjs: JS, ts: JS, typescript: JS, tsx: JS,
  json: JSON_L, jsonc: JSON_L, json5: JSON_L,
  py: PY, python: PY,
  sh: SH, bash: SH, shell: SH, zsh: SH, console: SH,
  ps: PS, ps1: PS, powershell: PS, pwsh: PS,
  html: HTML, xml: HTML, svg: HTML, vue: HTML,
  css: CSS, scss: CSS, less: CSS,
  sql: SQL, yaml: YAML, yml: YAML, toml: YAML,
  md: MD, markdown: MD, diff: DIFF, patch: DIFF,
};

export const SUPPORTED_LANGS = Object.keys(ALIAS);
const MAX_HIGHLIGHT = 40_000;
const compiled = new WeakMap<Lang, { rules: [TokClass | null, RegExp][]; words?: RegExp }>();

function prep(l: Lang) {
  let c = compiled.get(l);
  if (!c) { c = { rules: l.rules.map(([k, r]) => [k, y(r)] as [TokClass | null, RegExp]), words: l.words && y(l.words) }; compiled.set(l, c); }
  return c;
}

export function normalizeLang(lang: string): string { return lang.trim().toLowerCase(); }
export function hasGrammar(lang: string): boolean { return normalizeLang(lang) in ALIAS; }

/** Tokenize `code`. Unknown languages / huge inputs return a single plain token. Concatenating all `v` always equals `code`. */
export function highlight(code: string, lang: string): Token[] {
  const L = ALIAS[normalizeLang(lang)];
  if (!L || code.length > MAX_HIGHLIGHT) return [{ c: null, v: code }];
  const { rules, words } = prep(L);
  const out: Token[] = [];
  let plain = "";
  const flush = () => { if (plain) { out.push({ c: null, v: plain }); plain = ""; } };
  const push = (c: TokClass | null, v: string) => {
    flush();
    const last = out[out.length - 1];
    if (last && last.c === c && c !== null) last.v += v; else out.push({ c, v });
  };
  let i = 0;
  outer: while (i < code.length) {
    for (const [k, re] of rules) {
      re.lastIndex = i;
      const m = re.exec(code);
      if (m && m[0].length) { push(k, m[0]); i += m[0].length; continue outer; }
    }
    if (words) {
      words.lastIndex = i;
      const m = words.exec(code);
      if (m) {
        const w = L.ci ? m[0].toLowerCase() : m[0];
        let cls: TokClass | null = null;
        if (L.keywords?.has(w)) cls = "k";
        else if (L.literals?.has(w)) cls = "n";
        else if (L.fnCall && code[i + m[0].length] === "(") cls = "f";
        else if (!L.ci && /^[A-Z][a-z]/.test(m[0]) && L === JS) cls = "t";
        if (cls) push(cls, m[0]); else plain += m[0];
        i += m[0].length; continue;
      }
    }
    plain += code[i]; i++;
  }
  flush();
  return out;
}
