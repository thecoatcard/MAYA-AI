/**
 * Image attachments (paste / drop / file picker) for the chat composer and the new-task box. Pure helpers, unit tested.
 * Limits mirror the backend (apps/desktop/README.md "Image input"): png / jpeg / webp / gif, 5 MB each, 4 per message, 12 MB total.
 * The renderer additionally downscales big pictures (long side > 2048 px) before base64 so fewer tokens are spent.
 */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;
export const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const MAX_SIDE = 2048;
export const JPEG_QUALITY = 0.9;
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";

export const isImageMime = (m: unknown): m is ImageMime => typeof m === "string" && (IMAGE_MIMES as readonly string[]).includes(m.toLowerCase());
/** Normalise "image/jpg" and friends to the canonical mime the backend expects. */
export const canonicalMime = (m: string): string => { const l = m.toLowerCase(); return l === "image/jpg" || l === "image/pjpeg" ? "image/jpeg" : l; };

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** One attachment in the tray. `error` items are shown (so the reason is visible) but never sent. */
export interface PendingImage {
  id: string; name: string; mime: string; bytes: number;
  /** base64 without the data: prefix; absent for errors */
  dataBase64?: string;
  /** object URL for the thumbnail (revoked when the item leaves the tray) */
  previewUrl?: string;
  /** the encoded picture, so a sent message can hand it to the thumbnail cache instead of fetching it back */
  blob?: Blob;
  error?: string;
  /** the picture was scaled down before encoding (shown as a note) */
  downscaledFrom?: { w: number; h: number };
}

export const okImages = (list: readonly PendingImage[]) => list.filter((i) => !i.error && i.dataBase64);
export const totalBytes = (list: readonly PendingImage[]) => okImages(list).reduce((n, i) => n + i.bytes, 0);

/** Short, user-facing reason a file cannot be attached; null when it can. Checked on the picked file BEFORE any work. */
export function rejectReason(file: { name: string; type: string; size: number }, current: readonly PendingImage[]): string | null {
  if (!isImageMime(canonicalMime(file.type || ""))) return `${file.name || "This file"} is not a supported image (PNG, JPEG, WebP or GIF).`;
  const ok = okImages(current);
  if (ok.length >= MAX_IMAGES) return `You can attach up to ${MAX_IMAGES} images per message.`;
  return null;
}

/** After encoding: the size rules that need the final byte count. */
export function sizeReason(name: string, bytes: number, current: readonly PendingImage[]): string | null {
  if (bytes > MAX_IMAGE_BYTES) return `${name} is ${formatBytes(bytes)}; the limit is ${formatBytes(MAX_IMAGE_BYTES)} per image.`;
  if (totalBytes(current) + bytes > MAX_TOTAL_BYTES) return `Adding ${name} would pass the ${formatBytes(MAX_TOTAL_BYTES)} limit per message.`;
  return null;
}

/** Scale (w, h) so the long side is at most `max`, never up. */
export function fitSize(w: number, h: number, max = MAX_SIDE): { w: number; h: number; scaled: boolean } {
  const long = Math.max(w, h);
  if (!(long > max) || !(w > 0) || !(h > 0)) return { w, h, scaled: false };
  const k = max / long;
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)), scaled: true };
}

/** Downscale only when the long side exceeds the limit AND the picture is not an (animated-capable) GIF. */
export function shouldDownscale(mime: string, w: number, h: number): boolean {
  if (canonicalMime(mime) === "image/gif") return false; // a canvas would flatten the animation to one frame
  return fitSize(w, h).scaled;
}

/** Keep the re-encoded bytes only when they are smaller than the original. */
export const keepDownscaled = (originalBytes: number, newBytes: number) => newBytes > 0 && newBytes < originalBytes;

/** Output type of the canvas re-encode: PNG stays PNG, everything else becomes JPEG-compatible (webp stays webp). */
export function outputMime(mime: string): "image/png" | "image/jpeg" | "image/webp" {
  const m = canonicalMime(mime);
  return m === "image/png" ? "image/png" : m === "image/webp" ? "image/webp" : "image/jpeg";
}

/** A name for a pasted screenshot ("image.png" is what browsers give every clipboard image). */
export function pastedName(name: string, mime: string, n: number): string {
  const ext = canonicalMime(mime) === "image/jpeg" ? "jpg" : canonicalMime(mime).replace("image/", "") || "png";
  if (name && !/^image\.(png|jpe?g|webp|gif)$/i.test(name)) return name;
  return `pasted-image-${n}.${ext}`;
}

/** Image files in a clipboard / drop payload. */
export function imageFiles(files: ArrayLike<File> | null | undefined): File[] {
  return Array.from(files ?? []).filter((f) => isImageMime(canonicalMime(f.type || "")));
}

/**
 * What a paste should do. Pictures win only when the clipboard carries no text: copying from a spreadsheet or a web page
 * puts text AND an image on the clipboard, and the text is what the user wants there.
 */
export function pasteAction(opts: { files: File[]; hasText: boolean }): "text" | "images" | "unsupported" {
  const imgs = imageFiles(opts.files);
  if (imgs.length > 0 && !opts.hasText) return "images";
  if (imgs.length === 0 && !opts.hasText && opts.files.length > 0) return "unsupported";
  return "text";
}

/** Pull the files out of a ClipboardEvent / DataTransfer in a way that works for both `files` and `items`. */
export function clipboardFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  const out: File[] = [];
  if (dt.files && dt.files.length) out.push(...Array.from(dt.files));
  else for (const it of Array.from(dt.items ?? [])) if (it.kind === "file") { const f = it.getAsFile(); if (f) out.push(f); }
  return out;
}

/** Payload for chat.send / tasks.create (only good items; name kept for the model and the chip). */
export function toWire(list: readonly PendingImage[]): { name: string; mime: string; dataBase64: string }[] {
  return okImages(list).map((i) => ({ name: i.name, mime: i.mime, dataBase64: i.dataBase64! }));
}

/* ---------- tray reducer ---------- */
export type TrayAction =
  | { type: "add"; item: PendingImage }
  | { type: "remove"; id: string }
  | { type: "clear" };

export function reduceTray(s: readonly PendingImage[], a: TrayAction): PendingImage[] {
  switch (a.type) {
    case "add": return s.some((x) => x.id === a.item.id) ? [...s] : [...s, a.item];
    case "remove": return s.filter((x) => x.id !== a.id);
    case "clear": return [];
  }
}

/* ---------- browser side: decode, downscale, encode (not unit tested; covered by check-composer) ---------- */
export interface Encoded { mime: string; bytes: number; dataBase64: string; blob: Blob; downscaledFrom?: { w: number; h: number } }

const toBase64 = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** Read a picture; downscale through a canvas when it is large and the result is smaller. Throws a short message on failure. */
export async function encodeImage(file: File): Promise<Encoded> {
  const mime = canonicalMime(file.type);
  const original = await file.arrayBuffer();
  let blob: Blob = new Blob([original], { type: mime });
  let bytes = original.byteLength;
  let data = original;
  let downscaledFrom: Encoded["downscaledFrom"];
  try {
    if (typeof createImageBitmap === "function" && typeof document !== "undefined") {
      const bmp = await createImageBitmap(blob);
      try {
        if (shouldDownscale(mime, bmp.width, bmp.height)) {
          const t = fitSize(bmp.width, bmp.height);
          const canvas = document.createElement("canvas");
          canvas.width = t.w; canvas.height = t.h;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(bmp, 0, 0, t.w, t.h);
            const out = outputMime(mime);
            const re: Blob | null = await new Promise((res) => canvas.toBlob(res, out, out === "image/png" ? undefined : JPEG_QUALITY));
            if (re && keepDownscaled(bytes, re.size)) {
              data = await re.arrayBuffer(); blob = re; bytes = re.size; downscaledFrom = { w: bmp.width, h: bmp.height };
              return { mime: re.type || out, bytes, dataBase64: toBase64(data), blob, downscaledFrom };
            }
          }
        }
      } finally { bmp.close?.(); }
    }
  } catch { /* undecodable in this browser: send the original bytes, the backend validates the magic bytes itself */ }
  return { mime, bytes, dataBase64: toBase64(data), blob, downscaledFrom };
}
