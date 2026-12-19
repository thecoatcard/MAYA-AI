// Real-filesystem operations on workspace files shown on the Artifacts page: rename, delete (recoverable), reveal, preview.
// Every operation re-validates the path (realpath inside the workspace) and refuses protected names.
import { lstat, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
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
const renameQueue = new KeyedQueue();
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
/** Best-effort index maintenance (the index only feeds artifacts.list, which re-validates anyway). */
async function patchIndex(cwd: string, from: string, to: string | null): Promise<void> {
  await queue.run(cwd, async () => {
    try {
      const j = JSON.parse(await readFile(indexFile(cwd), "utf8"));
      if (!Array.isArray(j?.items)) return;
      j.items = j.items.flatMap((x: any) => (x?.path === from ? (to ? [{ ...x, path: to }] : []) : [x]));
      await atomicWriteFile(indexFile(cwd), JSON.stringify(j, null, 1));
    } catch { /* no index */ }
  });
}

export async function renameArtifact(cwd: string, path: string, newName: string): Promise<{ path: string; name: string }> {
  const root = realpathSync.native(cwd);
  return renameQueue.run(root, () => renameInWorkspace(root, path, newName));
}

async function renameInWorkspace(cwd: string, path: string, newName: string): Promise<{ path: string; name: string }> {
  const name = validateName(newName);
  const src = await resolveArtifact(cwd, path);
  if (name === src.name) throw new Error("the new name is the same as the current name");
  const dest = join(dirname(src.abs), name);
  const existing = await lstat(dest).catch((error) => {
    if (error?.code !== "ENOENT") throw error;
    return null;
  });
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
  const src = await resolveArtifact(cwd, path);
  const trashDir = join(realpathSync.native(cwd), ".coatcard", "trash");
  await mkdir(trashDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let dest = join(trashDir, `${stamp}__${src.name}`);
  for (let i = 1; await lstat(dest).catch(() => null); i++) dest = join(trashDir, `${stamp}-${i}__${src.name}`);
  await rename(src.abs, dest);
  await writeFile(`${dest}.json`, JSON.stringify({ original: src.rel, deletedAt: now.toISOString() })).catch(() => {});
  await patchIndex(cwd, src.rel, null);
  await pruneTrash(trashDir);
  return { ok: true, method: "coatcard-trash", trashPath: posix(relative(realpathSync.native(cwd), dest)) };
}

/** Keep at most 200 trashed files (oldest removed from the listing's perspective only when far over the cap). */
async function pruneTrash(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((n) => !n.endsWith(".json"));
    if (names.length <= 200) return;
    const { rm } = await import("node:fs/promises");
    for (const n of names.sort().slice(0, names.length - 200)) { await rm(join(dir, n), { force: true }); await rm(join(dir, `${n}.json`), { force: true }); }
  } catch { /* ignore */ }
}

/** Validated absolute path for the shell (Electron main reveals/opens it). The sidecar itself never spawns a file manager. */
export async function revealArtifact(cwd: string, path: string): Promise<{ path: string; absPath: string }> {
  const r = await resolveArtifact(cwd, path);
  return { path: r.rel, absPath: r.abs };
}

export type ArtifactPreview =
  | { path: string; kind: "text"; text: string; truncated: boolean; size: number }
  | { path: string; kind: "image"; count?:number; mime: string; dataUrl: string; size: number }
  | { path: string; kind: "unsupported"; reason: string; size: number };

export async function previewArtifact(cwd: string, path: string, index=1): Promise<ArtifactPreview> {
  const r = await resolveArtifact(cwd, path);
  const size = (await stat(r.abs)).size;
  const ext = extname(r.name).toLowerCase();
  if (ext === ".pptx" && size <= 16 * 1024 * 1024) {
    try {
      const {previewSlide}=await import("@coatcard/tools-office");
      const {bytes,count}=await previewSlide(cwd,r.rel,index);
      if(count && bytes.length<=PREVIEW_IMAGE_MAX) return {path:r.rel,kind:"image",count,mime:"image/png",dataUrl:"data:image/png;base64,"+bytes.toString("base64"),size};
    } catch { /* Preserve the external open action on unsupported files. */ }
  }
  if (ext === ".pdf" && size <= 16 * 1024 * 1024) {
    try {
      const { previewPdf } = await import("@coatcard/tools-office");
      let count=1;
      const image = await previewPdf(await readFile(r.abs),index,n=>{count=n});
      if (image.length <= PREVIEW_IMAGE_MAX) {
        return { path: r.rel, kind: "image", count, mime: "image/png", dataUrl: "data:image/png;base64," + image.toString("base64"), size };
      }
    } catch { /* Encrypted, unsupported or damaged PDF. Keep the open action available. */ }
  }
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

/** Only deliver a scoped generation receipt whose content still matches the chat card. */
export async function downloadRender(cwd:string,id:string,sha256:string) {
  if(!/^[a-f0-9-]{36}$/i.test(id)) throw Error("Invalid render ID");
  const {createHash}=await import("node:crypto");
  const manifest=await resolveInside(cwd,".coatcard/renders/"+id+".json");
  const saved=JSON.parse(await readFile(manifest,"utf8"));
  if(saved.id!==id || saved.result.sha256!==sha256) throw Error("Unknown render");
  const target=await resolveArtifact(cwd,saved.spec.path);
  if((await stat(target.abs)).size>16*1024*1024) throw Error("Open large files in the workspace");
  const bytes=await readFile(target.abs);
  if(createHash("sha256").update(bytes).digest("hex")!==sha256) throw Error("File has changed");
  return {name:target.name,bytes:bytes.toString("base64")};
}

/** Rebuild scoped cards from committed manifests, never from model text. */
export async function renderedFiles(cwd:string, owner:string) {
  const root=await resolveInside(cwd,".coatcard/renders");
  const names=await readdir(root).catch((e:NodeJS.ErrnoException)=>{
    if(e.code==="ENOENT") return [];
    throw e;
  });
  const cards=[];
  for(const name of names) {
    if(!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
    try {
      const path=await resolveInside(cwd,".coatcard/renders/"+name);
      const m=JSON.parse(await readFile(path,"utf8"));
      if(m.owner!==owner || m.id+".json"!==name || !/^[a-f0-9]{64}$/.test(m.result.sha256)) continue;
      const target=await resolveArtifact(cwd,m.spec.path);
      const size=(await stat(target.abs)).size;
      if(size!==m.size) continue;
      cards.push({id:m.id,path:target.rel,size,sha256:m.result.sha256,createdAt:m.createdAt});
    } catch { /* A deleted or corrupt item must not prevent session recovery. */ }
  }
  return cards.sort((a,b)=>a.createdAt-b.createdAt);
}

/** Attach outputs from existing specialist tools to the same conversation history. */
export async function saveSpecialistReceipt(cwd:string,path:string,owner:string,tool:string) {
  const {createHash,randomUUID}=await import("node:crypto");
  const file=await resolveArtifact(cwd,path);
  const data=await readFile(file.abs);
  if(!data.length) throw Error("Empty artifact");
  const id=randomUUID();
  const sha256=createHash("sha256").update(data).digest("hex");
  const card={id,path:file.rel,size:data.length,sha256};
  const root=await resolveInside(cwd,".coatcard/renders");
  await mkdir(root,{recursive:true});
  await writeFile(join(root,id+".json"),JSON.stringify({id,owner,createdAt:Date.now(),size:data.length,
    spec:{path:file.rel},result:{engine:tool,sha256}}),{flag:"wx",mode:0o600});
  return card;
}
