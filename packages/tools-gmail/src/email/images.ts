import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { LocalImage } from "./render.js";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif" };

function sniff(b: Buffer): string | undefined {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && /^GIF8[79]a/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  return undefined;
}

/** Load a local image (inside cwd, png/jpg/gif, <= 5 MB, magic bytes checked) as an inline-CID attachment. */
export async function loadLocalImage(cwd: string, path: string): Promise<LocalImage> {
  const abs = resolve(cwd, path);
  const rel = relative(resolve(cwd), abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Image path escapes working directory: ${path}`);
  const ext = extname(abs).toLowerCase();
  if (!TYPES[ext]) throw new Error(`Image "${path}": only png, jpg and gif are allowed.`);
  const st = await stat(abs);
  if (!st.isFile()) throw new Error(`Image "${path}" is not a file.`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`Image "${path}" is ${(st.size / 1048576).toFixed(1)} MB; the cap is 5 MB.`);
  const content = await readFile(abs);
  const type = sniff(content);
  if (!type) throw new Error(`Image "${path}" is not a valid png/jpg/gif file.`);
  const cid = `img-${createHash("sha1").update(abs).digest("hex").slice(0, 12)}@coatcard`;
  return { cid, filename: basename(abs), contentType: type, content };
}

/** Paths referenced by blocks (imagePath / image blocks) and by relative <img src> in an html fragment. */
export function referencedImagePaths(input: { blocks?: { imagePath?: string }[]; html?: string; inlineImages?: string[] }): string[] {
  const set = new Set<string>(input.inlineImages ?? []);
  for (const b of input.blocks ?? []) if (b.imagePath) set.add(b.imagePath);
  if (input.html) {
    for (const m of input.html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const src = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (src && !/^[a-z][a-z0-9+.-]*:/i.test(src)) set.add(src);
    }
  }
  return [...set];
}

export async function loadImages(cwd: string, paths: string[]): Promise<Map<string, LocalImage>> {
  const m = new Map<string, LocalImage>();
  let total = 0;
  for (const p of paths) {
    const li = await loadLocalImage(cwd, p);
    total += li.content.length;
    if (total > 15 * 1024 * 1024) throw new Error("Inline images exceed 15 MB in total.");
    m.set(p, li);
  }
  return m;
}
