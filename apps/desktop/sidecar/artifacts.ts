import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { realpathSync, type Stats } from "node:fs";
import { resolveInside } from "@coatcard/tools-fs";
import { atomicWriteFile, KeyedQueue } from "./fsutil.js";

export interface Artifact { path: string; name: string; kind: string; size: number; modifiedAt: string }

export const ARTIFACT_CAP = 200;
const INDEX_CAP = 500;
const SCAN_EXT = new Set([".pptx", ".docx", ".xlsx", ".pdf", ".png", ".jpg", ".jpeg", ".md", ".csv"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".coatcard"]);
const KINDS: Record<string, string> = {
  ".pptx": "presentation", ".docx": "document", ".xlsx": "spreadsheet", ".pdf": "pdf",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".md": "markdown", ".csv": "csv",
};
export const kindOf = (name: string) => KINDS[extname(name).toLowerCase()] ?? "file";

/** Tools whose successful run produces a file, and the arg holding its path. */
export const ARTIFACT_TOOLS: Record<string, string> = {
  render_file: "path", write_file: "path", create_pptx: "path", create_docx: "path", edit_docx: "out", create_xlsx: "path", edit_xlsx: "out", create_pdf: "path", assemble_pdf_book: "path", merge_pdf: "out",
};

const indexFile = (cwd: string) => join(cwd, ".coatcard", "artifacts.json");
const posix = (p: string) => p.split(sep).join("/");
const queue = new KeyedQueue();

/** Resolve `p` (relative or absolute) to a workspace-relative posix path of an existing regular file, or null. Never escapes the workspace. */
async function relIfInside(cwd: string, p: string): Promise<{ rel: string; st: Stats } | null> {
  try {
    const real = await resolveInside(cwd, p);
    const st = await stat(real);
    if (!st.isFile()) return null;
    const rel = relative(realpathSync.native(cwd), real);
    if (!rel || rel.startsWith("..") || rel.split(sep).some((s) => SKIP_DIRS.has(s))) return null;
    return { rel: posix(rel), st };
  } catch { return null; }
}

export interface OfficeArtifactReceipt { path: string; fingerprint: string }

/** Metadata only. A missing target is distinct from an unreadable or unverified path. */
export async function readOfficeArtifactState(cwd: string, path: string): Promise<{ path: string; fingerprint: string | null; size: number } | null> {
  try {
    const real = await resolveInside(cwd, path);
    const rel = relative(realpathSync.native(cwd), real);
    if (!rel || rel.startsWith("..") || rel.split(sep).some(s => SKIP_DIRS.has(s)) ||
        ![".docx", ".pdf", ".xlsx", ".pptx", ".zip", ".txt", ".md", ".html", ".csv", ".json"].includes(extname(rel).toLowerCase())) return null;
    const st = await stat(real).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return null; throw e; });
    if (!st) return { path: posix(rel), fingerprint: null, size: 0 };
    if (!st.isFile()) return null;
    const { dev, ino, size, mtimeMs, ctimeMs } = st;
    return { path: posix(rel), fingerprint: [dev, ino, size, mtimeMs, ctimeMs].join(":"), size };
  } catch { return null; }
}

export async function readOfficeArtifactReceipt(cwd: string, path: string): Promise<OfficeArtifactReceipt | null> {
  const state = await readOfficeArtifactState(cwd, path);
  return state?.fingerprint && state.size > 0 ? { path: state.path, fingerprint: state.fingerprint } : null;
}

interface IndexFile { items: { path: string; at: string }[] }
async function readIndex(cwd: string): Promise<IndexFile> {
  try {
    const j = JSON.parse(await readFile(indexFile(cwd), "utf8"));
    if (Array.isArray(j?.items)) return { items: j.items.filter((x: any) => x && typeof x.path === "string").slice(0, INDEX_CAP) };
  } catch { /* none yet */ }
  return { items: [] };
}

/** Record a file an agent tool produced. Silently ignores anything outside the workspace or not a file. */
export function recordArtifact(cwd: string, p: string): Promise<void> {
  return queue.run(cwd, async () => {
    const hit = await relIfInside(cwd, p);
    if (!hit) return;
    const idx = await readIndex(cwd);
    idx.items = [{ path: hit.rel, at: new Date().toISOString() }, ...idx.items.filter((x) => x.path !== hit.rel)].slice(0, INDEX_CAP);
    await atomicWriteFile(indexFile(cwd), JSON.stringify(idx, null, 1));
  }).catch(() => {});
}

async function scan(cwd: string, dirRel: string, depth: number, out: string[]): Promise<void> {
  let ents;
  try { ents = await readdir(join(cwd, dirRel), { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (dirRel && depth > 0 && !SKIP_DIRS.has(e.name)) await scan(cwd, rel, depth - 1, out);
    } else if (e.isFile() && SCAN_EXT.has(extname(e.name).toLowerCase())) out.push(rel);
    if (out.length > 2000) return;
  }
}

/** Agent-produced files (index) merged with office/image/text files at the workspace top level and under outputs/ (depth <= 2). Newest first. */
export async function listArtifacts(cwd: string): Promise<Artifact[]> {
  const candidates = new Set<string>((await readIndex(cwd)).items.map((x) => x.path));
  const found: string[] = [];
  await scan(cwd, "", 0, found);
  await scan(cwd, "outputs", 2, found);
  for (const f of found) candidates.add(f);
  const out: Artifact[] = [];
  for (const c of candidates) {
    const hit = await relIfInside(cwd, c); // re-validates (a tampered index cannot point outside)
    if (!hit) continue;
    const name = hit.rel.split("/").pop()!;
    out.push({ path: hit.rel, name, kind: kindOf(name), size: hit.st.size, modifiedAt: hit.st.mtime.toISOString() });
  }
  return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, ARTIFACT_CAP);
}
