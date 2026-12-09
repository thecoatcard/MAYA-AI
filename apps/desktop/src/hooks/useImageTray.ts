import { useCallback, useEffect, useReducer, useRef, type ClipboardEvent, type DragEvent } from "react";
import { clipboardFiles, encodeImage, imageFiles, pasteAction, pastedName, reduceTray, rejectReason, sizeReason, toWire, type PendingImage } from "../lib/images.js";

const MAX_READ_BYTES = 40 * 1024 * 1024; // do not even read absurd files (the backend limit is 5 MB after downscaling)

/**
 * The thumbnails above a message box: paste (Ctrl+V), drag-drop from the OS and the file picker all end up in `add`.
 * Everything is validated up front (type, count) and after encoding (size); a rejected file stays in the tray as an error chip
 * so the reason is visible, and is never sent. Object URLs are revoked when a chip is removed or the box unmounts.
 */
export function useImageTray(opts: { /** a reason images cannot be attached right now (voice on, backend without support) */ disabledReason?: string | null; onNotice?: (text: string) => void } = {}) {
  const [items, dispatch] = useReducer(reduceTray, [] as PendingImage[]);
  const ref = useRef<PendingImage[]>(items);
  ref.current = items;
  const seq = useRef(0);
  const nameSeq = useRef(0);
  const busy = useRef(0);
  const alive = useRef(true);
  const owned = useRef(new Set<string>()); // preview URLs this tray still owns
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => { alive.current = true; const urls = owned.current; return () => { alive.current = false; for (const u of urls) URL.revokeObjectURL(u); urls.clear(); }; }, []);

  const add = useCallback(async (files: File[]) => {
    const blocked = optsRef.current.disabledReason;
    if (blocked) { optsRef.current.onNotice?.(blocked); return; }
    for (const f of files) {
      const id = `img${++seq.current}`;
      const name = pastedName(f.name, f.type, ++nameSeq.current);
      const fail = (error: string) => { if (alive.current) dispatch({ type: "add", item: { id, name, mime: f.type, bytes: f.size, error } }); };
      const bad = rejectReason(f, ref.current);
      if (bad) { fail(bad); continue; }
      if (f.size > MAX_READ_BYTES) { fail(`${name} is too large to attach.`); continue; }
      busy.current++;
      try {
        const enc = await encodeImage(f);
        if (!alive.current) return;
        const tooBig = sizeReason(name, enc.bytes, ref.current);
        if (tooBig) { fail(tooBig); continue; }
        const previewUrl = URL.createObjectURL(enc.blob);
        owned.current.add(previewUrl);
        const item: PendingImage = { id, name, mime: enc.mime, bytes: enc.bytes, dataBase64: enc.dataBase64, previewUrl, blob: enc.blob, downscaledFrom: enc.downscaledFrom };
        ref.current = reduceTray(ref.current, { type: "add", item }); // so the next file in this batch sees it
        dispatch({ type: "add", item });
      } catch { fail(`Could not read ${name}.`); }
      finally { busy.current--; }
    }
  }, []);

  const remove = useCallback((id: string) => {
    const it = ref.current.find((x) => x.id === id);
    if (it?.previewUrl) { URL.revokeObjectURL(it.previewUrl); owned.current.delete(it.previewUrl); }
    dispatch({ type: "remove", id });
  }, []);

  /** After a send the sent message keeps the preview URLs (`keepUrls`); a discard revokes them. */
  const clear = useCallback((keepUrls = false) => {
    if (!keepUrls) for (const it of ref.current) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
    for (const it of ref.current) if (it.previewUrl) owned.current.delete(it.previewUrl);
    dispatch({ type: "clear" });
  }, []);

  /** Ctrl+V. Text pastes are untouched; a clipboard with only pictures becomes attachments. */
  const onPaste = useCallback((e: ClipboardEvent<HTMLElement>) => {
    const dt = e.clipboardData;
    const files = clipboardFiles(dt);
    const hasText = !!dt && Array.from(dt.types ?? []).some((t) => t === "text/plain" || t === "text/html" || t === "Text");
    const act = pasteAction({ files, hasText });
    if (act === "text") return;
    e.preventDefault();
    if (act === "images") void add(imageFiles(files));
    else optsRef.current.onNotice?.("That clipboard content is not a supported image (PNG, JPEG, WebP or GIF).");
  }, [add]);

  /** True when a drag carries OS files (not an in-app path drag). */
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const onDropFiles = useCallback((e: DragEvent): boolean => {
    if (!hasFiles(e)) return false;
    const files = Array.from(e.dataTransfer.files ?? []);
    if (!files.length) return false;
    e.preventDefault();
    void add(files);
    return true;
  }, [add]);

  return { items, add, remove, clear, onPaste, onDropFiles, hasFiles, wire: () => toWire(ref.current), isBusy: () => busy.current > 0 };
}
export type ImageTray = ReturnType<typeof useImageTray>;
