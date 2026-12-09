import { useEffect, useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { useIntents } from "../../lib/sidebar/intents.js";
import { previewStore, usePreviewTarget } from "../../lib/workbench/bus.js";
import { isMarkdown } from "../../lib/artifacts.js";
import { formatSize } from "../../lib/format.js";
import { Markdown } from "../../lib/markdown.js";
import { CloseIcon, ExternalIcon, FileIcon } from "../../components/Icons.js";
import { EmptyCard } from "../../components/EmptyCard.js";

type Preview =
  | { kind: "text"; text: string; truncated?: boolean; size?: number }
  | { kind: "image"; dataUrl: string; mime?: string; size?: number }
  | { kind: "unsupported"; message?: string; reason?: string };

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);

/** Text, Markdown or image preview of the selected artifact or of a clicked file chip. */
export function PreviewPanel() {
  const tp = useTransport();
  const target = usePreviewTarget();
  const { selArtifact } = useIntents();
  const path = target?.path ?? selArtifact;
  const [p, setP] = useState<Preview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const canOpen = typeof window !== "undefined" && !!window.coatcard?.openPath;

  useEffect(() => {
    if (!path) { setP(null); setErr(null); return; }
    let alive = true;
    setP(null); setErr(null);
    tp.request<Preview>("artifacts.preview", { path }).then((r) => { if (alive) setP(r); }, (e) => { if (alive) setErr(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [tp, path, target?.nonce]);

  const open = async () => {
    if (!path) return;
    try {
      const r = await tp.request<{ absPath: string }>("artifacts.reveal", { path });
      await window.coatcard?.openPath?.(r.absPath);
    } catch { /* the preview stays; nothing to report */ }
  };

  if (!path) return <div className="pn" data-testid="preview-panel"><p className="pn-empty">Nothing to preview. Click a file chip in a message, or preview a file on the Artifacts page, and it shows here.</p></div>;
  const name = baseName(path);
  return (
    <div className="pn" data-testid="preview-panel">
      <div className="pn-toolbar">
        <span className="pn-place" title={path}>{name}{p && "size" in p && p.size ? ` · ${formatSize(p.size)}` : ""}</span>
        <span className="grow" />
        {canOpen && <button type="button" className="icon-btn small" aria-label={`Open ${name} in its own app`} title="Open" onClick={() => void open()}><ExternalIcon size={14} /></button>}
        <button type="button" className="icon-btn small" aria-label="Close preview" title="Close preview" onClick={() => previewStore.set(null)}><CloseIcon size={14} /></button>
      </div>
      <div className="pn-scroll pn-pad pv-body" data-autofocus tabIndex={-1}>
        {err ? <p className="q-error" role="alert">{err}</p>
          : !p ? <div role="status" aria-label="Loading preview"><span className="skeleton-lines wide" aria-hidden="true"><i /><i /><i /></span></div>
          : p.kind === "image" ? <img className="drawer-img" src={p.dataUrl} alt={`Preview of ${name}`} />
          : p.kind === "text" ? (
            <>
              {isMarkdown(name) ? <div className="drawer-md"><Markdown text={p.text} /></div> : <pre className="drawer-pre">{p.text}</pre>}
              {p.truncated && <p className="pn-dim">Showing the start of a long file.</p>}
            </>
          )
          : <EmptyCard icon={FileIcon} title="No preview for this file type">{p.message ?? p.reason ?? "Use Open to view it in its own app."}</EmptyCard>}
      </div>
    </div>
  );
}
