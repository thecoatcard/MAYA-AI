import { useState } from "react";
import type { Turn } from "../hooks/useTurns.js";
import { useTransport } from "../hooks/useTransport.js";
import { artifactScope, openPreview } from "../lib/workbench/bus.js";
import { formatSize } from "../lib/format.js";
export function GeneratedFile({file}:{file:NonNullable<Turn["files"]>[number]}) {
  const transport=useTransport();
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  async function download() {
    const scope=artifactScope();
    setBusy(true);
    setFailed(false);
    try {
      const data=await transport.request<{name:string;bytes:string}>("artifacts.downloadRender",{id:file.id,sha256:file.sha256});
      if(scope!==artifactScope()) return;
      const bytes=Uint8Array.from(atob(data.bytes),c=>c.charCodeAt(0));
      const link=document.createElement("a");
      link.href=URL.createObjectURL(new Blob([bytes],{type:"application/octet-stream"}));
      link.download=data.name;
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <div className="mail-results">
    <strong>{file.path}</strong>
    <p className="hint">{formatSize(file.size)} · Saved to workspace</p>
    <button type="button" onClick={()=>openPreview(file.path)}>Preview file</button>{" "}
    <button type="button" disabled={busy} onClick={()=>void download()}>{busy?"Checking file…":"Download"}</button>
    {failed && <p role="alert">Could not verify this download. Check the original in your workspace.</p>}
  </div>;
}
