import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isInsideWorkspace } from "./rules.js";

/**
 * Pre-modification snapshots in <cwd>/.coatcard/checkpoints/<id>/ (manifest.json + blobs/N), one checkpoint per agent turn.
 * Restoring an id also undoes every newer checkpoint (newest first), so the files end up exactly as before that turn.
 */
export const CHECKPOINT_LIMITS = {
  maxTotalBytes: 100 * 1024 * 1024,
  maxCount: 50,
  /** Binary files above this are never snapshotted. */
  maxBinaryBytes: 5 * 1024 * 1024,
  /** Text files above this are never snapshotted. */
  maxTextBytes: 20 * 1024 * 1024,
  maxFilesPerCheckpoint: 500,
};

export type SkipReason = "outside-workspace" | "too-large" | "secret" | "internal" | "unreadable" | "too-many";
export interface CheckpointEntry {
  /** Workspace-relative, forward slashes. */
  path: string;
  /** false = the file did not exist before (restoring deletes it). */
  existed: boolean;
  size?: number;
  blob?: string;
  skipped?: SkipReason;
}
export interface Checkpoint { id: string; createdAt: string; label: string; entries: CheckpointEntry[] }
export interface CheckpointInfo {
  id: string;
  createdAt: string;
  label: string;
  /** Snapshotted files (skipped ones excluded). */
  files: number;
  paths: string[];
  skipped: { path: string; reason: SkipReason }[];
  bytes: number;
}

const ID = /^[\w.-]{1,80}$/;
const SECRET_NAME = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|credentials(\.json)?)$/i;
const toPosix = (p: string) => p.split("\\").join("/");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function renameRetry(from: string, to: string) {
  for (let i = 0; ; i++) {
    try { await rename(from, to); return; }
    catch (e: any) { if (i >= 5 || !/EPERM|EBUSY|EACCES/.test(String(e?.code))) throw e; await sleep(20 * (i + 1)); }
  }
}
const tmpName = (f: string) => `${f}.${process.pid}.${randomBytes(3).toString("hex")}.cptmp`;
async function atomicWrite(file: string, data: string | Buffer) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = tmpName(file);
  try { await writeFile(tmp, data); await renameRetry(tmp, file); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}

const newId = () => `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`;

/** One in-progress checkpoint (a turn). snapshot() keeps the FIRST seen state of each path. */
export class CheckpointTurn {
  private cp?: Checkpoint;
  private seen = new Set<string>();
  private blobN = 0;
  constructor(private store: CheckpointStore, private label: string) {}
  get id(): string | undefined { return this.cp?.id; }

  snapshot(paths: string[]): Promise<void> {
    return this.store.lock(async () => {
      let failures = 0;
      for (const p of paths) {
        try { await this.one(p); } catch { failures++; }
      }
      if (failures) throw new Error(`Checkpoint capture failed for ${failures} path(s)`);
    });
  }

  private async one(p: string) {
    const cwd = this.store.cwd;
    const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
    const rel = toPosix(relative(cwd, abs));
    if (this.seen.has(rel)) return;
    this.seen.add(rel);
    const entry: CheckpointEntry = { path: rel, existed: false };
    const cp = (this.cp ??= { id: newId(), createdAt: new Date().toISOString(), label: this.label, entries: [] });
    if (!isInsideWorkspace(cwd, abs)) { cp.entries.push({ ...entry, skipped: "outside-workspace" }); }
    else if (rel === ".coatcard" || rel.startsWith(".coatcard/") || rel === ".git" || rel.startsWith(".git/")) { return; }
    else if (SECRET_NAME.test(basename(abs))) { cp.entries.push({ ...entry, skipped: "secret" }); }
    else if (cp.entries.length >= CHECKPOINT_LIMITS.maxFilesPerCheckpoint) { cp.entries.push({ ...entry, skipped: "too-many" }); }
    else {
      let st;
      try { st = await stat(abs); } catch { st = undefined; }
      if (!st) cp.entries.push(entry); // did not exist
      else if (!st.isFile()) { cp.entries.push({ ...entry, skipped: "unreadable" }); }
      else {
        const bin = await looksBinary(abs);
        if (st.size > (bin ? CHECKPOINT_LIMITS.maxBinaryBytes : CHECKPOINT_LIMITS.maxTextBytes)) cp.entries.push({ ...entry, existed: true, size: st.size, skipped: "too-large" });
        else {
          const data = await readFile(abs);
          const blob = `blobs/${++this.blobN}`;
          await atomicWrite(join(this.store.dirOf(cp.id), blob), data);
          cp.entries.push({ ...entry, existed: true, size: data.length, blob });
        }
      }
    }
    await atomicWrite(join(this.store.dirOf(cp.id), "manifest.json"), JSON.stringify(cp));
    await this.store.prune(cp.id);
  }
}

async function looksBinary(file: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, "r");
    const b = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(b, 0, 8192, 0);
    return b.subarray(0, bytesRead).includes(0);
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
}

export class CheckpointStore {
  readonly root: string;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(readonly cwd: string, private limits = CHECKPOINT_LIMITS) {
    this.cwd = resolve(cwd);
    this.root = join(this.cwd, ".coatcard", "checkpoints");
  }
  dirOf(id: string) { return join(this.root, id); }
  /** Serialize store operations (snapshots, prune, restore). */
  lock<T>(job: () => Promise<T>): Promise<T> {
    const p = this.chain.catch(() => {}).then(job);
    this.chain = p;
    return p;
  }
  /** Start a checkpoint (nothing is written until the first snapshot). */
  begin(label: string): CheckpointTurn { return new CheckpointTurn(this, label.replace(/\s+/g, " ").trim().slice(0, 120) || "turn"); }

  private async readManifest(id: string): Promise<Checkpoint | undefined> {
    if (!ID.test(id)) return undefined;
    try {
      const j = JSON.parse(await readFile(join(this.dirOf(id), "manifest.json"), "utf8"));
      if (j && j.id === id && Array.isArray(j.entries)) return j as Checkpoint;
    } catch { /* missing / corrupt */ }
    return undefined;
  }

  private async ids(): Promise<string[]> {
    try { return (await readdir(this.root, { withFileTypes: true })).filter((d) => d.isDirectory() && ID.test(d.name)).map((d) => d.name).sort(); } catch { return []; }
  }

  private async sizeOf(id: string): Promise<number> {
    const m = await this.readManifest(id);
    return m ? m.entries.reduce((n, e) => n + (e.blob ? e.size ?? 0 : 0), 0) : 0;
  }

  /** Drop the oldest checkpoints beyond the count/size caps (never `keep`, the newest). */
  async prune(keep?: string): Promise<void> {
    const ids = await this.ids();
    const sizes = new Map<string, number>();
    let total = 0;
    for (const id of ids) { const s = await this.sizeOf(id); sizes.set(id, s); total += s; }
    let count = ids.length;
    for (const id of ids) {
      if (count <= this.limits.maxCount && total <= this.limits.maxTotalBytes) break;
      if (id === keep || id === ids[ids.length - 1]) continue;
      await rm(this.dirOf(id), { recursive: true, force: true }).catch(() => {});
      total -= sizes.get(id) ?? 0;
      count--;
    }
  }

  /** Checkpoints, newest first. Corrupt ones are skipped. */
  async list(): Promise<CheckpointInfo[]> {
    const out: CheckpointInfo[] = [];
    for (const id of (await this.ids()).reverse()) {
      const m = await this.readManifest(id);
      if (!m) continue;
      const done = m.entries.filter((e) => !e.skipped);
      out.push({
        id, createdAt: String(m.createdAt), label: String(m.label ?? ""),
        files: done.length, paths: done.map((e) => e.path).slice(0, 200),
        skipped: m.entries.filter((e) => e.skipped).map((e) => ({ path: e.path, reason: e.skipped! })).slice(0, 50),
        bytes: done.reduce((n, e) => n + (e.blob ? e.size ?? 0 : 0), 0),
      });
    }
    return out;
  }

  /**
   * Restore the files as they were before checkpoint `id` (and undo every newer checkpoint too, newest first). Files that
   * did not exist are deleted. Staged first and applied last: if anything cannot be read/written nothing is changed.
   * The restored checkpoints are consumed. Returns the restored paths (relative).
   */
  restore(id: string): Promise<string[]> {
    return this.lock(async () => {
      if (!ID.test(id)) throw new Error("Invalid checkpoint id");
      const ids = await this.ids();
      const at = ids.indexOf(id);
      if (at < 0) throw new Error(`Unknown checkpoint: ${id.slice(0, 80)}`);
      const chain = ids.slice(at).reverse(); // newest first; the oldest one wins for every file
      const plan = new Map<string, CheckpointEntry & { dir: string }>();
      for (const cid of chain) {
        const m = await this.readManifest(cid);
        if (!m) throw new Error(`Checkpoint ${cid} is unreadable`);
        for (const e of m.entries) if (!e.skipped) plan.set(e.path, { ...e, dir: this.dirOf(cid) }); // older overwrites newer
      }
      const staged: { abs: string; tmp?: string; existed: boolean; rel: string }[] = [];
      try {
        for (const [rel, e] of plan) {
          const abs = resolve(this.cwd, rel);
          if (!isInsideWorkspace(this.cwd, abs)) throw new Error(`Refusing to restore outside the workspace: ${rel}`);
          if (e.existed) {
            if (!e.blob || !/^blobs\/\d+$/.test(e.blob)) throw new Error(`Checkpoint data missing for ${rel}`);
            const data = await readFile(join(e.dir, e.blob));
            await mkdir(dirname(abs), { recursive: true });
            const tmp = tmpName(abs);
            await writeFile(tmp, data);
            staged.push({ abs, tmp, existed: true, rel });
          } else staged.push({ abs, existed: false, rel });
        }
      } catch (e) {
        await Promise.all(staged.map((s) => (s.tmp ? unlink(s.tmp).catch(() => {}) : undefined)));
        throw e;
      }
      const restored: string[] = [];
      for (const s of staged) {
        if (s.existed) await renameRetry(s.tmp!, s.abs);
        else await rm(s.abs, { force: true, recursive: false }).catch(() => {});
        restored.push(s.rel);
      }
      for (const cid of chain) await rm(this.dirOf(cid), { recursive: true, force: true }).catch(() => {});
      return restored;
    });
  }

  /** The latest checkpoint's id, if any. */
  async latest(): Promise<string | undefined> { return (await this.ids()).pop(); }
}
