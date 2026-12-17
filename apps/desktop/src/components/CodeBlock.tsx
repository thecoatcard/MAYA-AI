import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { copyText } from "../lib/clipboard.js";
import { hasGrammar, highlight, normalizeLang } from "../lib/highlight.js";
import { CheckIcon, CopyIcon, WrapIcon } from "./Icons.js";

const LABEL: Record<string, string> = { ts: "TypeScript", typescript: "TypeScript", tsx: "TSX", js: "JavaScript", javascript: "JavaScript", jsx: "JSX", py: "Python", python: "Python", sh: "Shell", bash: "Bash", zsh: "Zsh", shell: "Shell", ps1: "PowerShell", powershell: "PowerShell", pwsh: "PowerShell", yml: "YAML", yaml: "YAML", md: "Markdown", markdown: "Markdown", json: "JSON", html: "HTML", css: "CSS", sql: "SQL", diff: "Diff" };

/** Fenced code: language label, wrap toggle, copy button, lightweight highlighting. */
export const CodeBlock = memo(function CodeBlock({ lang, code, closed = true, pending = false }: { lang: string; code: string; closed?: boolean; pending?: boolean }) {
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // While the fence grows, avoid repeatedly tokenizing and remounting an entire code block.
  const tokens = useMemo(() => pending ? undefined : highlight(code, lang), [code, lang, pending]);
  const l = normalizeLang(lang);
  const label = LABEL[l] ?? (l || "text");
  const block = useId();
  const copy = async () => {
    const ok = await copyText(code);
    if (!ok) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };
  return (
    <div className={`md-codeblock${closed ? "" : " open"}`}>
      <div className="md-code-head">
        <span className="md-lang">{label}</span>
        <span className="md-code-actions">
          <button type="button" className="md-code-btn" aria-pressed={wrap} aria-controls={block} aria-label={`Wrap lines in ${label} code`} title="Toggle line wrapping" onClick={() => setWrap((w) => !w)}><WrapIcon size={14} /><span>Wrap</span></button>
          <button type="button" className={`md-code-btn${copied ? " ok" : ""}`} onClick={() => void copy()} aria-label={copied ? "Copied" : "Copy code"}>
            {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}<span role="status">{copied ? "Copied" : "Copy"}</span>
          </button>
        </span>
      </div>
      <pre id={block} className={`md-pre${wrap ? " wrap" : ""}`} data-lang={hasGrammar(l) ? l : undefined} aria-label={`${label} code`} tabIndex={0}>
        <code>{tokens ? tokens.map((t, i) => (t.c ? <span key={i} className={`tok-${t.c}`}>{t.v}</span> : t.v)) : code}</code>
      </pre>
    </div>
  );
});
