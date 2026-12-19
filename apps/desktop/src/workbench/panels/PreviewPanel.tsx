import { useEffect, useRef, useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { useIntents } from "../../lib/sidebar/intents.js";
import { artifactScope, clearPreview, usePreviewTarget } from "../../lib/workbench/bus.js";
import { isMarkdown } from "../../lib/artifacts.js";
import { formatSize } from "../../lib/format.js";
import { Markdown } from "../../lib/markdown.js";
import { CloseIcon, ExternalIcon, FileIcon } from "../../components/Icons.js";
import { Skeleton } from "../../ui/index.js";
import { useWorkbench } from "../useWorkbench.js";
import { InspectorEmpty } from "./InspectorParts.js";

type Preview =
  | { kind: "text"; text: string; truncated?: boolean; size?: number }
  | { kind: "image"; count?:number; dataUrl: string; mime?: string; size?: number }
  | { kind: "unsupported"; message?: string; reason?: string };

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);

/** Keyed by file selection, so switching never flashes an older file under the new name. */
function FilePreview({ path, explicit }: { path: string; explicit: boolean }) {
  const tp = useTransport();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState(false);
  const [index,setIndex]=useState(1);
  const [retry, setRetry] = useState(0);
  const alive = useRef(false);
  const canOpen = typeof window !== "undefined" && !!window.coatcard?.openPath;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    let current = true;
    setError(null);
    tp.request<Preview>("artifacts.preview", { path,index }).then(
      (result) => { if (current) setPreview(result); },
      (e) => { if (current) setError(String(e?.message ?? e)); },
    );
    return () => { current = false; };
  }, [tp, path, retry,index]);

  const open = async () => {
    const scope = artifactScope();
    setOpenError(false);
    try {
      const result = await tp.request<{ absPath: string }>("artifacts.reveal", { path });
      if (alive.current && scope === artifactScope()) await window.coatcard?.openPath?.(result.absPath);
    } catch { if (alive.current && scope === artifactScope()) setOpenError(true); }
  };
  const name = baseName(path);
  const type = preview?.kind === "image" ? "Image"
    : preview?.kind === "text" ? (isMarkdown(name) ? "Markdown" : "Text")
    : preview?.kind === "unsupported" ? "Preview unavailable" : null;

  return <>
    <header className="inspector-heading inspector-preview-head">
      <div className="inspector-actions">
        <p className="inspector-scope">{explicit ? "Opened file" : "Selected artifact"}</p>
        <span className="inspector-spacer" />
        {canOpen && <button type="button" className="icon-btn small" aria-label={"Open " + name + " in its own app"} title="Open in its own app" onClick={() => void open()}><ExternalIcon size={14} /></button>}
        <button type="button" className="icon-btn small" aria-label="Close preview" title="Close preview" onClick={clearPreview}><CloseIcon size={14} /></button>
      </div>
      <h3 title={path}><FileIcon size={16} />{name}</h3>
      {name !== path && <p className="inspector-file-path" title={path}>{path}</p>}
      <p className="pn-dim">{[type, preview && "size" in preview && typeof preview.size === "number" ? formatSize(preview.size) : null].filter(Boolean).join(" · ")}</p>
      {preview?.kind==="image" && preview.count && <div className="inspector-actions">
        <button className="btn small" disabled={index<=1} onClick={()=>setIndex(n=>n-1)}>Previous</button>
        <span aria-live="polite">{path.toLowerCase().endsWith(".pptx")?"Slide layout":"Page"} {index} / {preview.count}</span>
        <button className="btn small" disabled={index>=preview.count} onClick={()=>setIndex(n=>n+1)}>Next</button>
      </div>}
    </header>
    <div className="pv-body" data-autofocus tabIndex={-1}>
      {openError && <p className="q-error" role="alert">Could not open this file in its own app.</p>}
      {error ? <InspectorEmpty title="Preview could not load"
        action={<button type="button" className="btn small" onClick={() => setRetry((n) => n + 1)}>Try again</button>}>{error}</InspectorEmpty>
        : !preview ? <Skeleton lines={3} label="Loading preview" />
        : preview.kind === "image" ? <img className="drawer-img" src={preview.dataUrl} alt={"Preview of " + name} />
        : preview.kind === "text" ? <>
          {preview.truncated && <p className="inspector-preview-limit" role="status">Showing the beginning of this file.</p>}
          {isMarkdown(name) ? <div className="drawer-md"><Markdown text={preview.text} /></div> : <pre className="drawer-pre">{preview.text}</pre>}
        </> : <InspectorEmpty title="No preview for this file type"
          action={canOpen ? <button type="button" className="btn small" onClick={() => void open()}>Open in its own app</button> : undefined}>
          {preview.message ?? preview.reason ?? (canOpen ? "You can still open the original file." : "Open the file in the desktop app to view it.")}
        </InspectorEmpty>}
    </div>
  </>;
}

export function PreviewPanel() {
  const wb = useWorkbench();
  const target = usePreviewTarget();
  const { selArtifact } = useIntents();
  const path = target?.path ?? selArtifact;
  return <div className="pn" data-testid="preview-panel">
    <div className="pn-scroll pn-pad inspector-body">
      {path ? <FilePreview key={JSON.stringify([path, target?.nonce])} path={path} explicit={!!target} />
        : <InspectorEmpty title="Nothing to preview"
          action={<button type="button" className="btn small" onClick={() => wb.navigate("artifacts")}>Browse artifacts</button>}>
          Choose a file on the Artifacts page or click a file chip in chat. The preview opens here without changing the file.
        </InspectorEmpty>}
    </div>
  </div>;
}
