import type { Transport } from "../transport.js";

/**
 * Thumbnails of images that are already stored by the backend (`attachments.get {id}` -> base64). A small LRU keeps the object URLs
 * of recently shown pictures; an evicted URL is revoked. Requests for the same id are shared while in flight. Unit tested with fakes.
 */
export interface UrlOps { create: (blob: Blob) => string; revoke: (url: string) => void }
export interface CacheEntry { url: string; mime: string; bytes: number }

const browserOps = (): UrlOps => ({ create: (b) => URL.createObjectURL(b), revoke: (u) => URL.revokeObjectURL(u) });

export function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new Blob([out], { type: mime });
}

export function createAttachmentCache(opts: { max?: number; ops?: UrlOps; decode?: (b64: string, mime: string) => Blob } = {}) {
  const max = opts.max ?? 32;
  const ops = opts.ops ?? browserOps();
  const decode = opts.decode ?? base64ToBlob;
  const lru = new Map<string, CacheEntry>(); // insertion order = recency (oldest first)
  const inflight = new Map<string, Promise<CacheEntry>>();
  const pinned = new Map<string, number>(); // ids currently shown: never evicted while someone displays them

  const touch = (id: string, e: CacheEntry) => { lru.delete(id); lru.set(id, e); };
  const evict = () => {
    for (const [id, e] of lru) {
      if (lru.size <= max) break;
      if ((pinned.get(id) ?? 0) > 0) continue;
      lru.delete(id); ops.revoke(e.url);
    }
  };

  return {
    peek(id: string): CacheEntry | undefined { const e = lru.get(id); if (e) touch(id, e); return e; },
    /** Store a picture the app already has locally (a sent image) under its backend id. */
    seed(id: string, blob: Blob): CacheEntry {
      const prev = lru.get(id);
      if (prev) { touch(id, prev); return prev; }
      const e = { url: ops.create(blob), mime: blob.type, bytes: blob.size };
      lru.set(id, e); evict();
      return e;
    },
    async get(tp: Pick<Transport, "request">, id: string): Promise<CacheEntry> {
      const hit = lru.get(id);
      if (hit) { touch(id, hit); return hit; }
      const pending = inflight.get(id);
      if (pending) return pending;
      const p = (async () => {
        const r = await tp.request<{ mime: string; bytes: number; dataBase64: string }>("attachments.get", { id });
        if (!r || typeof r.dataBase64 !== "string" || typeof r.mime !== "string") throw new Error("Attachment not available.");
        const blob = decode(r.dataBase64, r.mime);
        const e: CacheEntry = { url: ops.create(blob), mime: r.mime, bytes: typeof r.bytes === "number" ? r.bytes : blob.size };
        lru.set(id, e); evict();
        return e;
      })().finally(() => { inflight.delete(id); });
      inflight.set(id, p);
      return p;
    },
    pin(id: string) { pinned.set(id, (pinned.get(id) ?? 0) + 1); },
    unpin(id: string) { const n = (pinned.get(id) ?? 0) - 1; if (n <= 0) pinned.delete(id); else pinned.set(id, n); evict(); },
    size: () => lru.size,
    ids: () => [...lru.keys()],
    clear() { for (const e of lru.values()) ops.revoke(e.url); lru.clear(); },
  };
}
export type AttachmentCache = ReturnType<typeof createAttachmentCache>;

/** App-wide cache (one backend per window). */
export const attachmentCache: AttachmentCache = createAttachmentCache();
