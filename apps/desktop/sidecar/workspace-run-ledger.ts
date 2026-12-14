import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_WORKSPACE_RUN_ENTRIES = 128;
const MAX_BYTES = MAX_WORKSPACE_RUN_ENTRIES * 640;
const LOCK_NAME = "workspace-run-ledger.lock";
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const identity = (s: Stats) => String(s.dev) + ":" + String(s.ino);
const key = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const exists = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "EEXIST";
const validTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const validId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const validHash = (v: unknown): v is string => typeof v === "string" && HASH.test(v);

export interface WorkspaceRunIntent {
  runId: string;
  callId: string;
  surface: "chat" | "voice";
  operation: "edit" | "undo";
}
export interface WorkspaceRunFinish {
  outcome: "applied" | "not_applied" | "unknown";
  receiptId?: string;
}
export interface WorkspaceRunEntry {
  attemptId: string;
  runKey: string;
  callKey: string;
  surface: WorkspaceRunIntent["surface"];
  operation: WorkspaceRunIntent["operation"];
  startedAt: number;
  status: "running" | "applied" | "not_applied" | "outcome_unknown";
  finishedAt?: number;
  receiptId?: string;
}
export interface WorkspaceRunStatus {
  blocked: boolean;
  blockedReason?: "running" | "unknown_outcome" | "owner_uncertain" | "ledger_unavailable" | "capacity";
  entries: WorkspaceRunEntry[];
}
interface Location {
  workspace: string;
  workspaceId: string;
  appData: string;
  dir: string;
  log: string;
  lockDir: string;
  lock: string;
}
interface Claim {
  attemptId: string;
  lockId: string;
  lockDirId: string;
  logDirId: string;
  loc: Location;
}
interface Scan {
  entries: WorkspaceRunEntry[];
  invalid: boolean;
  fileId?: string;
}
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

function contains(root: string, path: string): boolean {
  const rel = relative(key(root), key(path));
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

/** Resolve the existing prefix without creating directories or following a dangling redirect. */
async function pathPrefix(path: string): Promise<string> {
  try { await lstat(path); } catch (e) {
    const parent = dirname(path);
    if (!missing(e) || parent === path) throw e;
    return join(await pathPrefix(parent), relative(parent, path));
  }
  return realpath(path);
}

async function dirIdentity(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || key(await realpath(path)) !== key(path)) throw new Error("Invalid run-ledger directory.");
  return identity(stat);
}

/** Directory entries are synced on POSIX. Windows uses file sync; no power-loss guarantee. */
async function syncDir(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const h = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try { await h.sync(); } finally { await h.close(); }
}

async function ensureDir(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); await syncDir(dirname(path)); }
  catch (e) { if (!exists(e)) throw e; }
  await dirIdentity(path);
}

async function readSmall(path: string, max: number): Promise<{ id: string; value: string } | undefined> {
  let first: Stats;
  try { first = await lstat(path); }
  catch (e) { if (missing(e)) return undefined; throw e; }
  if (!first.isFile() || first.isSymbolicLink() || first.nlink !== 1 || first.size > max) throw new Error("Invalid run-ledger record.");
  const file = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || identity(first) !== identity(stat) || stat.size > max) throw new Error("Run-ledger identity changed.");
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat();
    if (length !== bytes.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error("Run-ledger changed while reading.");
    return { id: identity(stat), value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } finally { await file.close(); }
}

/** Scan a validated prefix only. Bad or partial tails block writes; never truncate or replay. */
function scanLog(file?: { id: string; value: string }): Scan {
  const entries = new Map<string, WorkspaceRunEntry>();
  if (!file) return { entries: [], invalid: false };
  const lines = file.value.split("\n");
  let invalid = lines.pop() !== "";
  const seen = new Set<string>();
  for (const line of lines) {
    try {
      const b = JSON.parse(line) as Record<string, unknown>;
      if (b.v !== 1 || !validId(b.attemptId)) throw new Error();
      if (b.kind === "intent") {
        if (entries.size >= MAX_WORKSPACE_RUN_ENTRIES || entries.has(b.attemptId) || !validHash(b.runKey) || !validHash(b.callKey) || seen.has(b.callKey)
            || (b.surface !== "chat" && b.surface !== "voice") || (b.operation !== "edit" && b.operation !== "undo") || !validTime(b.startedAt)
            || Object.keys(b).length !== 8) throw new Error();
        seen.add(b.callKey);
        entries.set(b.attemptId, { attemptId: b.attemptId, runKey: b.runKey, callKey: b.callKey, surface: b.surface, operation: b.operation, startedAt: b.startedAt, status: "outcome_unknown" });
      } else if (b.kind === "finish") {
        const prior = entries.get(b.attemptId);
        if (!prior || prior.finishedAt !== undefined || !validTime(b.finishedAt) || b.finishedAt < prior.startedAt
            || (b.outcome !== "applied" && b.outcome !== "not_applied" && b.outcome !== "unknown")
            || (b.receiptId !== undefined && (b.outcome !== "applied" || !validId(b.receiptId)))
            || Object.keys(b).length !== (b.receiptId === undefined ? 5 : 6)) throw new Error();
        prior.status = b.outcome === "unknown" ? "outcome_unknown" : b.outcome;
        prior.finishedAt = b.finishedAt;
        if (validId(b.receiptId)) prior.receiptId = b.receiptId;
      } else throw new Error();
    } catch { invalid = true; break; }
  }
  return { entries: [...entries.values()], invalid, fileId: file.id };
}

/**
 * Local-filesystem-only metadata journal. Each effect holds an exclusive claim in protected
 * workspace metadata, independent of the app profile, until a verified terminal record is synced.
 * An orphaned claim is never taken over. Restart recovery reports, never resumes approved work.
 */
export class WorkspaceRunLedger {
  private tail: Promise<unknown> = Promise.resolve();
  private active?: Claim;
  private activeLogId?: string;
  private uncertain = false;
  private readonly now: () => number;

  constructor(private readonly options: { root: string; userData: string; now?: () => number }) { this.now = options.now ?? Date.now; }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => {});
    return next;
  }

  private async location(): Promise<Location> {
    const workspace = await realpath(resolve(this.options.root));
    const workspaceId = await dirIdentity(workspace);
    const appData = await pathPrefix(resolve(this.options.userData));
    const dir = join(appData, "workspace-run-ledgers");
    const log = join(dir, sha(JSON.stringify([key(workspace), workspaceId])) + ".jsonl");
    if (contains(workspace, dir) || contains(workspace, await pathPrefix(dir))) throw new Error("Run ledger must be outside the workspace.");
    const lockDir = join(workspace, ".coatcard");
    return { workspace, workspaceId, appData, dir, log, lockDir, lock: join(lockDir, LOCK_NAME) };
  }

  private async lockExists(loc: Location): Promise<boolean> {
    try { await dirIdentity(loc.lockDir); } catch (e) { if (missing(e)) return false; throw e; }
    try { await lstat(loc.lock); return true; } catch (e) { if (missing(e)) return false; throw e; }
  }

  private async scan(loc: Location): Promise<Scan> {
    try { await dirIdentity(loc.dir); } catch (e) { if (missing(e)) return scanLog(); throw e; }
    return scanLog(await readSmall(loc.log, MAX_BYTES));
  }

  private async assertOwner(claim: Claim): Promise<void> {
    const { loc } = claim;
    if (await dirIdentity(loc.workspace) !== loc.workspaceId || await dirIdentity(loc.lockDir) !== claim.lockDirId) throw new Error("Run-ledger owner directory changed.");
    const file = await readSmall(loc.lock, 64);
    if (!file || file.id !== claim.lockId || file.value !== claim.attemptId + "\n") throw new Error("Run-ledger owner claim changed.");
  }

  private async claim(loc: Location, attemptId: string, logDirId: string): Promise<Claim> {
    await ensureDir(loc.lockDir);
    const lockDirId = await dirIdentity(loc.lockDir);
    if (await dirIdentity(loc.workspace) !== loc.workspaceId) throw new Error("Workspace identity changed.");
    let file;
    try { file = await open(loc.lock, "wx", 0o600); }
    catch (e) { if (exists(e)) throw new Error("Workspace recovery is required or another write is active."); throw e; }
    try {
      await file.writeFile(attemptId + "\n");
      await file.sync();
      const claim = { attemptId, lockId: identity(await file.stat()), lockDirId, logDirId, loc };
      await this.assertOwner(claim);
      await syncDir(loc.lockDir);
      return claim;
    } catch {
      this.uncertain = true;
      throw new Error("Workspace owner claim could not be verified.");
    } finally { await file.close(); }
  }

  private async append(claim: Claim, record: unknown, priorId?: string): Promise<string> {
    await this.assertOwner(claim);
    if (await dirIdentity(claim.loc.dir) !== claim.logDirId) throw new Error("Run-ledger directory identity changed.");
    const data = Buffer.from(JSON.stringify(record) + "\n");
    const file = await open(claim.loc.log, priorId ? constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW : "ax", 0o600);
    try {
      const stat = await file.stat();
      const id = identity(stat);
      if (!stat.isFile() || stat.nlink !== 1 || (priorId && priorId !== id) || stat.size + data.length > MAX_BYTES) throw new Error("Run-ledger file identity or capacity changed.");
      await this.assertOwner(claim);
      if (await dirIdentity(claim.loc.dir) !== claim.logDirId) throw new Error("Run-ledger directory identity changed.");
      const pathStat = await lstat(claim.loc.log);
      if (!pathStat.isFile() || pathStat.isSymbolicLink() || identity(pathStat) !== id) throw new Error("Run-ledger path changed.");
      const { bytesWritten } = await file.write(data);
      if (bytesWritten !== data.length) throw new Error("Incomplete run-ledger write.");
      await file.sync();
      if (!priorId) await syncDir(claim.loc.dir);
      const written = await readSmall(claim.loc.log, MAX_BYTES);
      if (!written || written.id !== id || Buffer.byteLength(written.value) !== stat.size + data.length
          || !written.value.endsWith(data.toString("utf8"))) throw new Error("Synced run-ledger record could not be verified.");
      await this.assertOwner(claim);
      return id;
    } finally { await file.close(); }
  }

  private async release(claim: Claim): Promise<void> {
    await this.assertOwner(claim);
    await unlink(claim.loc.lock);
    await syncDir(claim.loc.lockDir);
  }

  status(): Promise<WorkspaceRunStatus> {
    return this.serial(async () => {
      try {
        const loc = await this.location();
        const scan = await this.scan(loc);
        const locked = await this.lockExists(loc).catch(() => undefined);
        const active = this.active;
        let reason: WorkspaceRunStatus["blockedReason"];
        if (this.uncertain || scan.invalid) reason = "ledger_unavailable";
        else if (locked === undefined) reason = "owner_uncertain";
        else if (active) {
          const ownerVerified = await this.assertOwner(active).then(() => true, () => false);
          const entry = scan.entries.find((e) => e.attemptId === active.attemptId && e.finishedAt === undefined);
          if (!ownerVerified || !entry || active.loc.log !== loc.log || this.activeLogId !== scan.fileId) reason = "ledger_unavailable";
          else entry.status = "running";
        }
        if (!reason && scan.entries.some((e) => e.status === "outcome_unknown")) reason = "unknown_outcome";
        if (!reason && locked) reason = active ? "running" : "owner_uncertain";
        if (!reason && scan.entries.length >= MAX_WORKSPACE_RUN_ENTRIES) reason = "capacity";
        return { blocked: !!reason, ...(reason ? { blockedReason: reason } : {}), entries: scan.entries };
      } catch { return { blocked: true, blockedReason: "ledger_unavailable", entries: [] }; }
    });
  }

  begin(intent: WorkspaceRunIntent): Promise<{ attemptId: string }> {
    return this.serial(async () => {
      const { runId, callId, surface, operation } = intent;
      if (typeof runId !== "string" || !runId || runId.length > 1024 || typeof callId !== "string" || !callId || callId.length > 1024
          || (surface !== "chat" && surface !== "voice") || (operation !== "edit" && operation !== "undo")) throw new Error("Invalid run-ledger scope.");
      if (this.uncertain || this.active) throw new Error("Workspace recovery is required or another write is active.");
      const loc = await this.location();
      const runKey = sha(JSON.stringify([surface, runId]));
      const callKey = sha(JSON.stringify([runKey, operation, callId]));
      const startedAt = this.now();
      if (!validTime(startedAt)) throw new Error("Invalid run-ledger clock.");
      const attemptId = randomUUID();
      const check = (scan: Scan) => {
        if (scan.invalid || scan.entries.some((e) => e.status === "outcome_unknown")) throw new Error("Workspace recovery is required.");
        if (scan.entries.length >= MAX_WORKSPACE_RUN_ENTRIES) throw new Error("Workspace run ledger is full.");
        if (scan.entries.some((e) => e.callKey === callKey)) throw new Error("This file action already has a run-ledger record.");
      };
      check(await this.scan(loc));
      if (await this.lockExists(loc)) throw new Error("Workspace recovery is required or another write is active.");
      await mkdir(loc.appData, { recursive: true, mode: 0o700 });
      await ensureDir(loc.dir);
      const claimed = await this.claim(loc, attemptId, await dirIdentity(loc.dir));
      let released = false;
      try {
        const scan = await this.scan(loc);
        if (scan.invalid || scan.entries.some((e) => e.status === "outcome_unknown")) throw new Error("Workspace recovery is required.");
        if (scan.entries.length >= MAX_WORKSPACE_RUN_ENTRIES || scan.entries.some((e) => e.callKey === callKey)) {
          await this.release(claimed);
          released = true;
          check(scan);
        }
        this.activeLogId = await this.append(claimed, { v: 1, kind: "intent", attemptId, runKey, callKey, surface, operation, startedAt }, scan.fileId);
      } catch (e) {
        // A clean duplicate/capacity race was rejected without appending. Otherwise retain the claim.
        if (!released) this.uncertain = true;
        throw e;
      }
      this.active = claimed;
      return { attemptId };
    });
  }

  /** Host-only ownership fence, awaited immediately before dispatching the effect. */
  assertActive(attemptId: string): Promise<void> {
    return this.serial(async () => {
      const claim = this.active;
      if (this.uncertain || !claim || claim.attemptId !== attemptId || !this.activeLogId) throw new Error("Unknown or interrupted run-ledger attempt.");
      try {
        await this.assertOwner(claim);
        if (await dirIdentity(claim.loc.dir) !== claim.logDirId) throw new Error("Run-ledger directory identity changed.");
        const scan = await this.scan(claim.loc);
        if (scan.invalid || scan.fileId !== this.activeLogId || !scan.entries.some((e) => e.attemptId === attemptId && e.finishedAt === undefined)) {
          throw new Error("Active run-ledger record changed.");
        }
        await this.assertOwner(claim);
      } catch {
        this.uncertain = true;
        throw new Error("Workspace run-ledger ownership could not be verified. Recovery is required.");
      }
    });
  }

  finish(attemptId: string, result: WorkspaceRunFinish): Promise<void> {
    return this.serial(async () => {
      const claim = this.active;
      const { outcome, receiptId } = result;
      if (this.uncertain || !claim || claim.attemptId !== attemptId || !this.activeLogId) throw new Error("Unknown or interrupted run-ledger attempt.");
      if ((outcome !== "applied" && outcome !== "not_applied" && outcome !== "unknown")
          || (receiptId !== undefined && (outcome !== "applied" || !validId(receiptId)))) throw new Error("Invalid run-ledger receipt.");
      try {
        const scan = await this.scan(claim.loc);
        const entry = scan.entries.find((e) => e.attemptId === attemptId && e.finishedAt === undefined);
        if (scan.invalid || scan.fileId !== this.activeLogId || !entry) throw new Error("Active run-ledger record changed.");
        const finishedAt = Math.max(entry.startedAt, this.now());
        if (!validTime(finishedAt)) throw new Error("Invalid run-ledger clock.");
        await this.append(claim, { v: 1, kind: "finish", attemptId, finishedAt, outcome, ...(receiptId ? { receiptId } : {}) }, scan.fileId);
        if (outcome !== "unknown") await this.release(claim);
        this.active = undefined;
        this.activeLogId = undefined;
      } catch {
        this.uncertain = true;
        throw new Error("File outcome could not be durably finalized. Workspace recovery is required.");
      }
    });
  }
}
