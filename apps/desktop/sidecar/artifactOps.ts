// Real-filesystem operations on workspace files shown on the Artifacts page: rename, delete (recoverable), reveal, preview.
// Every operation re-validates the path (realpath inside the workspace) and refuses protected names.
import { lstat, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { redactSecrets, resolveInside } from "@coatcard/tools-fs";
import { atomicWriteFile, KeyedQueue } from "./fsutil.js";

export const NAME_MAX = 120;
export const PREVIEW_TEXT_MAX = 64 * 1024;
export const PREVIEW_IMAGE_MAX = 2 * 1024 * 1024;
const PROTECTED_DIRS = new Set([".git", ".coatcard", "node_modules"]);
const RESERVED_WIN = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const TEXT_EXT = new Set([".md", ".txt", ".csv", ".json", ".log", ".yml", ".yaml", ".xml", ".html", ".css", ".js", ".ts", ".tsx", ".jsx", ".py", ".sh", ".toml", ".ini", ".tsv"]);
const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const queue = new KeyedQueue();
const posix = (p: string) => p.split(sep).join("/");
const isEnvName = (n: string) => /^\.env/i.test(n);

export interface ResolvedArtifact { abs: string; rel: string; name: string }

/** Validate a user-supplied new file name (not a path). Returns the trimmed name or throws. */
export function validateName(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("name must be a string");
  const n = raw.trim();
  if (!n) throw new Error("name is empty");
  if (n.length > NAME_MAX) throw new Error(`name is too long (max ${NAME_MAX} characters)`);
  if (/[\u0000-\u001f\u007f]/.test(n)) throw new Error("name has control characters");
  if (/[\\/:*?"<>|]/.test(n)) throw new Error('name must not contain / \\ : * ? " < > |');
  if (n === "." || n === "..") throw new Error("invalid name");
  if (/[. ]$/.test(n)) throw new Error("name must not end with a dot or space");
  if (RESERVED_WIN.test(n.split(".")[0].trimEnd())) throw new Error("reserved name");
  if (isEnvName(n) || PROTECTED_DIRS.has(n.toLowerCase())) throw new Error("protected name");
  return n;
}

/** Resolve a workspace path to an existing regular file (not a link), outside protected dirs / .env*. */
export async function resolveArtifact(cwd: string, p: unknown): Promise<ResolvedArtifact> {
  if (typeof p !== "string" || !p || p.includes("\0") || p.length > 4096) throw new Error("invalid path");
  const abs = await resolveInside(cwd, p); // realpath inside the workspace, else throws
  const root = realpathSync.native(cwd);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || rel.split(sep).some((s) => PROTECTED_DIRS.has(s.toLowerCase()) || s === "..")) throw new Error("path is protected");
  if (isEnvName(basename(abs))) throw new Error("path is protected");
  // The requested path itself must not be a link (we never rename/delete through or onto a link).
  const lex = await lstat(join(root, rel)).catch(() => null);
  const asGiven = await lstat(resolveGiven(cwd, p)).catch(() => null);
  if (asGiven?.isSymbolicLink()) throw new Error("refusing to operate on a link");
  const st = lex ?? (await stat(abs).catch(() => null));
  if (!st) throw new Error("file not found");
  if (!st.isFile()) throw new Error("not a regular file");
  return { abs, rel: posix(rel), name: basename(abs) };
}
const resolveGiven = (cwd: string, p: string) => (/^([a-zA-Z]:)?[\\/]/.test(p) ? p : join(cwd, p));

const indexFile = (cwd: string) => join(cwd, ".coatcard", "artifacts.json");
async function requireDirectory(dir: string, create = false) {
  if (create) await mkdir(dir).catch((err) => { if (err.code !== "EEXIST") throw err; });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || relative(dir, realpathSync.native(dir)) !== "") {
    throw new Error("Refusing to use a linked artifact directory");
  }
}

/** Best-effort index maintenance (the index only feeds artifacts.list, which re-validates anyway). */
async function patchIndex(cwd: string, from: string, to: string | null): Promise<void> {
  try {
    await requireDirectory(dirname(indexFile(cwd)));
    if (!(await lstat(indexFile(cwd))).isFile()) return;
    const j = JSON.parse(await readFile(indexFile(cwd), "utf8"));
    if (!Array.isArray(j?.items)) return;
    j.items = j.items.flatMap((x: any) => (x?.path === from ? (to ? [{ ...x, path: to }] : []) : [x]));
    await atomicWriteFile(indexFile(cwd), JSON.stringify(j, null, 1));
  } catch { /* no index */ }
}

export async function renameArtifact(cwd: string, path: string, newName: string): Promise<{ path: string; name: string }> {
  const root = realpathSync.native(cwd);
  return queue.run(root, () => renameInWorkspace(root, path, newName));
}

async function renameInWorkspace(cwd: string, path: string, newName: string) {
  const name = validateName(newName);
  const src = await resolveArtifact(cwd, path);
  if (name === src.name) throw new Error("the new name is the same as the current name");
  const dest = join(dirname(src.abs), name);
  const existing = await lstat(dest).catch((err) => { if (err.code !== "ENOENT") throw err; return null; });
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("Refusing to rename onto a link");
    const same = await stat(src.abs).then((a) => stat(dest).then((b) => a.ino !== 0 && a.ino === b.ino && a.dev === b.dev)).catch(() => false);
    if (!same || name.toLowerCase() !== src.name.toLowerCase()) throw new Error(`"${name}" already exists`); // case-only rename of the same file is allowed
  }
  await rename(src.abs, dest);
  const rel = posix(join(dirname(src.rel), name)).replace(/^\.\//, "");
  await patchIndex(cwd, src.rel, rel);
  return { path: rel, name };
}

export type DeleteMethod = "coatcard-trash" | "electron-trash";
/** Moves the file into <cwd>/.coatcard/trash (recoverable). The Electron main process may offer shell.trashItem instead; this sidecar only does the local trash. */
export async function deleteArtifact(cwd: string, path: string, now = new Date()): Promise<{ ok: true; method: DeleteMethod; trashPath: string }> {
  const root = realpathSync.native(cwd);
  return queue.run(root, () => moveToTrash(root, path, now));
}

async function moveToTrash(cwd: string, path: string, now: Date) {
  const src = await resolveArtifact(cwd, path);
  const trashDir = join(cwd, ".coatcard", "trash");
  await requireDirectory(dirname(trashDir), true);
  await requireDirectory(trashDir, true);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const entries = new Set((await readdir(trashDir)).map(n => n.toLowerCase()));
  let name = `${stamp}__${src.name}`;
  for (let i = 1; entries.has(name.toLowerCase()) || entries.has(name.toLowerCase() + ".json"); i++) {
    name = `${stamp}-${i}__${src.name}`;
  }
  const dest = join(trashDir, name);
  const note = dest + ".json";
  await writeFile(note, JSON.stringify({ original: src.rel, deletedAt: now.toISOString() }), { flag: "wx" });
  try { await rename(src.abs, dest); }
  catch (error) { await unlink(note).catch(() => {}); throw error; }
  await patchIndex(cwd, src.rel, null);
  if (entries.size >= 400) await pruneTrash(trashDir);
  return { ok: true, method: "coatcard-trash", trashPath: posix(relative(cwd, dest)) } as const;
}

/** Count only regular files with a matching restore note, including JSON artifacts. */
async function pruneTrash(dir: string): Promise<void> {
  try {
    const files = new Set((await readdir(dir, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name));
    const candidates = [...files].filter(n => files.has(n + ".json") && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-\d+)?__/.test(n));
    if (candidates.length <= 200) return;
    let kept = 0;
    for (const name of candidates.sort().reverse()) {
      const file = join(dir, name);
      const note = file + ".json";
      try {
        if ((await lstat(note)).size > 32_768) continue;
        const meta = JSON.parse(await readFile(note, "utf8"));
        if (basename(meta.original) !== name.slice(name.indexOf("__") + 2) ||
            !name.startsWith(new Date(meta.deletedAt).toISOString().replace(/[:.]/g, "-"))) continue;
        if (++kept <= 200) continue;
        await unlink(file);
        await unlink(note);
      } catch { /* preserve unknown files and malformed pairs */ }
    }
  } catch { /* ignore */ }
}

/** Validated absolute path for the shell (Electron main reveals/opens it). The sidecar itself never spawns a file manager. */
export async function revealArtifact(cwd: string, path: string): Promise<{ path: string; absPath: string }> {
  const r = await resolveArtifact(cwd, path);
  return { path: r.rel, absPath: r.abs };
}

export type ArtifactPreview =
  | { path: string; kind: "text"; text: string; truncated: boolean; size: number }
  | { path: string; kind: "image"; mime: string; dataUrl: string; size: number }
  | { path: string; kind: "unsupported"; reason: string; size: number };

export async function previewArtifact(cwd: string, path: string): Promise<ArtifactPreview> {
  const r = await resolveArtifact(cwd, path);
  const size = (await stat(r.abs)).size;
  const ext = extname(r.name).toLowerCase();
  if (IMAGE_MIME[ext]) {
    if (size > PREVIEW_IMAGE_MAX) return { path: r.rel, kind: "unsupported", reason: `image is larger than ${PREVIEW_IMAGE_MAX / 1024 / 1024} MB`, size };
    return { path: r.rel, kind: "image", mime: IMAGE_MIME[ext], dataUrl: `data:${IMAGE_MIME[ext]};base64,${(await readFile(r.abs)).toString("base64")}`, size };
  }
  if (TEXT_EXT.has(ext)) {
    const { open } = await import("node:fs/promises");
    const fh = await open(r.abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(size, PREVIEW_TEXT_MAX));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) return { path: r.rel, kind: "unsupported", reason: "binary content", size };
      return { path: r.rel, kind: "text", text: redactSecrets(slice.toString("utf8")), truncated: size > PREVIEW_TEXT_MAX, size };
    } finally { await fh.close(); }
  }
  return { path: r.rel, kind: "unsupported", reason: "no preview for this file type", size };
}
