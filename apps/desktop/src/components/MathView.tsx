import { memo, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../lib/clipboard.js";
import { katexReady, loadKatex, renderMath } from "../lib/katexLoader.js";
import { CheckIcon, CopyIcon } from "./Icons.js";

/** Subscribes a component to "KaTeX has loaded"; kicks off the lazy load once. */
function useKatex(): { ready: boolean; failed: boolean } {
  const [ready, setReady] = useState(katexReady());
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (ready) return;
    let live = true;
    loadKatex().then(() => live && setReady(true), () => live && setFailed(true));
    return () => { live = false; };
  }, [ready]);
  return { ready, failed };
}

/** Raw-source fallback: invalid or not-yet-typeset TeX is shown verbatim in a subtle code span. */
function Raw({ tex, display, error }: { tex: string; display: boolean; error?: string }) {
  return <code className={`md-math-raw${error ? " err" : ""}${display ? " display" : ""}`} title={error ? `LaTeX error: ${error}` : undefined}>{tex}</code>;
}

export const MathInline = memo(function MathInline({ tex, display = false }: { tex: string; display?: boolean }) {
  const { ready } = useKatex();
  const res = useMemo(() => (ready ? renderMath(tex, display) : null), [ready, tex, display]);
  if (!res) return <Raw tex={tex} display={display} />;
  if (!res.ok) return <Raw tex={tex} display={display} error={res.error} />;
  return <span className={display ? "md-math md-math-disp" : "md-math"} dangerouslySetInnerHTML={{ __html: res.html }} />;
});

export const MathBlock = memo(function MathBlock({ tex, pending }: { tex: string; pending?: boolean }) {
  const { ready } = useKatex();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const res = useMemo(() => (ready && !pending ? renderMath(tex, true) : null), [ready, pending, tex]);
  if (pending) {
    return <div className="md-math-block pending" role="status" aria-label="Equation in progress"><span className="md-math-pending">Typesetting equation…</span></div>;
  }
  const copy = async () => {
    if (!(await copyText(tex))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };
  return (
    <div className="md-math-block" role="group" aria-label="Equation">
      <div className="md-math-scroll" tabIndex={0}>
        {res?.ok ? <div dangerouslySetInnerHTML={{ __html: res.html }} /> : <Raw tex={tex} display error={res && !res.ok ? res.error : undefined} />}
      </div>
      <button type="button" className={`md-math-copy${copied ? " ok" : ""}`} onClick={() => void copy()} aria-label={copied ? "LaTeX copied" : "Copy LaTeX"} title="Copy LaTeX">
        {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}<span>{copied ? "Copied" : "LaTeX"}</span>
      </button>
    </div>
  );
});
