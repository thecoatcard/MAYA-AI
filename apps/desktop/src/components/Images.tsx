import { memo, useEffect, useRef, useState } from "react";
import { attachmentCache } from "../lib/attachmentCache.js";
import { formatBytes, type PendingImage } from "../lib/images.js";
import { insertIntoComposer } from "../lib/composerBus.js";
import { notify } from "../lib/workbench/notify.js";
import { useTransport } from "../hooks/useTransport.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Tooltip } from "../ui/Tooltip.js";
import type { ImageRef } from "../lib/types.js";
import { AlertIcon, CloseIcon, FolderIcon, ImageIcon, SpinnerIcon } from "./Icons.js";
import { useContextMenu } from "./ContextMenu.js";

/* ---------------- tray above the message box ---------------- */

export function ImageTray({ items, onRemove, label = "Attached images" }: { items: readonly PendingImage[]; onRemove: (id: string) => void; label?: string }) {
  if (!items.length) return null;
  return (
    <ul className="img-tray" aria-label={label}>
      {items.map((i) => (
        <li key={i.id} className={`img-chip${i.error ? " bad" : ""}`} data-image={i.error ? "error" : "ok"}>
          {i.error
            ? <span className="img-thumb err" aria-hidden="true"><AlertIcon size={18} /></span>
            : <img className="img-thumb" src={i.previewUrl} alt={`Preview of ${i.name}`} draggable={false} />}
          <span className="img-meta">
            <span className="img-name" title={i.name}>{i.name}</span>
            {i.error
              ? <span className="img-err" role="alert">{i.error}</span>
              : <span className="img-sub">{formatBytes(i.bytes)}{i.downscaledFrom ? `, scaled down from ${i.downscaledFrom.w}x${i.downscaledFrom.h}` : ""}</span>}
          </span>
          <Tooltip label="Remove"><button type="button" className="img-x" aria-label={`Remove ${i.name}`} onClick={() => onRemove(i.id)}><CloseIcon size={12} /></button></Tooltip>
        </li>
      ))}
    </ul>
  );
}

/* ---------------- thumbnails of sent / loaded images ---------------- */

type UrlState = { url?: string; error?: string; loading: boolean };
/** Object URL for a stored attachment: lazily fetched (once per id, LRU cached). A just-sent picture shows its local URL meanwhile. */
export function useAttachmentUrl(img: ImageRef, enabled = true): UrlState {
  const tp = useTransport();
  const [st, setSt] = useState<UrlState>(() => {
    const hit = img.id ? attachmentCache.peek(img.id) : undefined;
    return hit ? { url: hit.url, loading: false } : img.localUrl ? { url: img.localUrl, loading: false } : img.id ? { loading: true } : { loading: false, error: "This image is no longer available." };
  });
  useEffect(() => {
    if (!enabled || !img.id) return;
    const id = img.id;
    let alive = true;
    attachmentCache.pin(id);
    const hit = attachmentCache.peek(id);
    if (hit) setSt({ url: hit.url, loading: false });
    else attachmentCache.get(tp, id).then((e) => { if (alive) setSt({ url: e.url, loading: false }); }, (e) => { if (alive) setSt((p) => (p.url ? p : { loading: false, error: String(e?.message ?? e) })); });
    return () => { alive = false; attachmentCache.unpin(id); };
  }, [tp, img.id, enabled]);
  return st;
}

/** Observe visibility so a long loaded session does not fetch every picture at once. */
function useVisible<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setSeen(true); io.disconnect(); } }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen];
}

export async function saveImageToFolder(tp: { request: <T = any>(m: string, p?: unknown) => Promise<T> }, img: ImageRef): Promise<void> {
  if (!img.id) return;
  try {
    const r = await tp.request<{ ok: boolean; path: string; mention: string; bytes: number }>("attachments.saveToFolder", { id: img.id, name: img.name });
    if (r?.ok !== true || typeof r.path !== "string" || !r.path.trim()) throw new Error("The save was not confirmed.");
    notify.push({
      text: `Saved ${r.path} in the working folder.`, tone: "ok", key: `img-save:${img.id}`,
      action: r.mention ? { label: `Insert ${r.mention}`, run: () => { if (!insertIntoComposer(r.mention)) notify.push({ text: `Type ${r.mention} to mention it.`, tone: "info" }); } } : undefined,
    });
  } catch (e: any) { notify.push({ text: `Could not save the image: ${String(e?.message ?? e)}`, tone: "error", key: `img-save:${img.id}` }); }
}

const Thumb = memo(function Thumb({ img, onOpen }: { img: ImageRef; onOpen: (i: ImageRef) => void }) {
  const tp = useTransport();
  const [ref, visible] = useVisible<HTMLLIElement>();
  const u = useAttachmentUrl(img, visible);
  const menu = useContextMenu("Image actions");
  const items = [
    { id: "open", label: "Open preview", icon: <ImageIcon size={14} />, onSelect: () => onOpen(img) },
    { id: "save", label: "Save to working folder", icon: <FolderIcon size={14} />, disabled: !img.id, onSelect: () => void saveImageToFolder(tp, img) },
  ];
  return (
    <li ref={ref} className="sent-img" onContextMenu={(e) => menu.openFromEvent(e, items)}>
      <Tooltip label={`${img.name} (${formatBytes(img.bytes)})`}>
        <button type="button" className="sent-img-open" aria-label={u.url ? `Open ${img.name}` : u.error || !u.loading ? `Preview unavailable for ${img.name}` : `Preview not loaded yet for ${img.name}`} onClick={() => onOpen(img)}>
          {u.url ? <img src={u.url} alt="" draggable={false} /> : u.error ? <span className="sent-img-ph err" title={u.error}><AlertIcon size={18} /></span> : <span className="sent-img-ph"><SpinnerIcon size={16} className="spin" /></span>}
        </button>
      </Tooltip>
      <Tooltip label="Save to working folder"><button type="button" className="sent-img-save" aria-label={`Save ${img.name} to the working folder`} disabled={!img.id} onClick={() => void saveImageToFolder(tp, img)}><FolderIcon size={13} /></button></Tooltip>
      {menu.element}
    </li>
  );
});

/** The pictures of one message (user bubble), with a preview dialog. */
export function SentImages({ images }: { images: readonly ImageRef[] }) {
  const [open, setOpen] = useState<ImageRef | null>(null);
  if (!images.length) return null;
  return (
    <>
      <ul className="sent-imgs" aria-label="Attached images">{images.map((i, k) => <Thumb key={i.id ?? `${i.name}${k}`} img={i} onOpen={setOpen} />)}</ul>
      {open && <ImageDialog img={open} onClose={() => setOpen(null)} />}
    </>
  );
}

/* ---------------- preview dialog ---------------- */

/** Preview of one picture in the shared `Dialog` (portal at the document root, flat scrim, focus trap, Escape closes, focus returns). */
export function ImageDialog({ img, onClose }: { img: ImageRef; onClose: () => void }) {
  const tp = useTransport();
  const u = useAttachmentUrl(img, true);
  return (
    <Dialog open onClose={onClose} title={img.name} description={formatBytes(img.bytes)} size="lg" className="img-dlg"
      footer={(
        <>
          <Tooltip label="Available once the message has been sent" disabled={!!img.id}><Button variant="secondary" iconLeading={<FolderIcon size={14} />} disabled={!img.id} onClick={() => void saveImageToFolder(tp, img)}>Save to working folder</Button></Tooltip>
          <Button variant="primary" onClick={onClose}>Close</Button>
        </>
      )}>
      <div className="img-dlg-body">
        {u.url ? <img src={u.url} alt={img.name} /> : u.error ? <p className="inline-err" role="alert"><AlertIcon size={14} /> {u.error}</p> : <SpinnerIcon size={22} className="spin" />}
      </div>
    </Dialog>
  );
}
