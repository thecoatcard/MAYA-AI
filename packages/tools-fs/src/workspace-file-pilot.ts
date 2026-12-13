import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, readdir, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ActionApprovalStore, type ApprovalProof, type RunCallScope } from "@coatcard/core";
import { isSensitivePath, redactSecrets } from "./safety.js";

const MAX_BYTES = 32 * 1024;
const MAX_DIFF_CHARS = 4096;
const MAX_CHECKPOINTS = 64;
const MAX_RECORD_BYTES = 48 * 1024;
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const identity = (s: Stats) => `${s.dev}:${s.ino}`;
const version = (s: Stats) => `${identity(s)}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const key = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;

export interface FilePilotGuard {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
}
export type FilePilotEffectOutcome = "applied" | "not_applied" | "unknown";
/** Optional durable hook owned by the native app, never supplied or invoked directly by the model. */
export interface FilePilotEffects {
  assertCanMutate?(): Promise<void>;
  begin(input: RunCallScope & { operation: "edit" | "undo" }): Promise<{
    assertActive?(): Promise<void>;
    finish(outcome: FilePilotEffectOutcome, receiptId?: string): Promise<void>;
  }>;
}
export interface WorkspaceFilePilotOptions {
  enabled?: boolean;
  workspaceId: string;
  workspaceRoot: string;
  /** An app-owned, private checkpoint directory outside the workspace. Never supplied by a model. */
  checkpointDir: string;
  now?: () => number;
  effects?: FilePilotEffects;
}
export interface FileEditPlan {
  path: string;
  oldText: string;
  newText: string;
}
export interface FileEditDiff {
  offset: number;
  removed: string;
  added: string;
}
export interface FileEditPreview extends ApprovalProof {
  path: string;
  diff: FileEditDiff;
  expiresAt: number;
}
export interface FileEditReceipt {
  id: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
}
interface Record extends FileEditReceipt {
  workspace: string;
  original: string;
  postIdentity: string;
}
interface Prepared {
  path: string;
  preDigest: string;
  preVersion: string;
  parentId: string;
  before: Buffer;
  after: Buffer;
}

function current(guard: FilePilotGuard): void {
  if (guard.signal?.aborted || guard.isCurrent?.() === false) throw new Error("File action is no longer current");
}

function parts(path: string): string[] {
  if (typeof path !== "string" || path.length === 0 || path.length > 512 || isAbsolute(path) || /^[\\/]/.test(path)) {
    throw new Error("Expected a workspace-relative file path");
  }
  const names = path.split(/[\\/]/);
  if (names.some((name) => !name || name === "." || name === ".." || /[:*?"<>|\x00-\x1f]|[ .]$/.test(name)
      || /^\.(?:git|coatcard|claude)$/i.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))) {
    throw new Error("Invalid or protected file path");
  }
  if (isSensitivePath(names.join("/"))) throw new Error("Sensitive file paths are unavailable");
  return names;
}

function asText(buf: Buffer): string {
  if (buf.includes(0)) throw new Error("Binary files are unavailable");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf); }
  catch { throw new Error("Only UTF-8 text files are supported"); }
}

async function boundedSnapshot(path: string, limit = MAX_BYTES) {
  const first = await lstat(path);
  if (!first.isFile() || first.isSymbolicLink() || first.nlink !== 1) throw new Error("Expected one regular, unlinked file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const start = await file.stat();
    if (!start.isFile() || start.nlink !== 1 || version(first) !== version(start)) throw new Error("File identity changed");
    if (start.size > limit) throw new Error("File is too large for the pilot");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("File is too large for the pilot");
    if (version(start) !== version(await file.stat()) || length !== start.size) throw new Error("File changed while being read");
    return { bytes: bytes.subarray(0, length), stat: start };
  } finally {
    await file.close();
  }
}

async function createTemp(parent: string, bytes: Buffer, mode: number) {
  const path = join(parent, `.coatcard-pilot-${randomUUID()}.tmp`);
  const file = await open(path, "wx", 0o600);
  let ok = false;
  try {
    await file.writeFile(bytes);
    await file.chmod(mode & 0o777);
    await file.sync();
    const stat = await file.stat();
    await file.close();
    ok = true;
    return { path, stat };
  } finally {
    if (!ok) {
      await file.close().catch(() => {});
      await unlink(path).catch(() => {});
    }
  }
}

// Process-local only: serializes pilot operations, not unrelated filesystem processes.
const tails = new Map<string, Promise<unknown>>();
async function locked<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const k = key(path);
  const before = tails.get(k) ?? Promise.resolve();
  const next = before.catch(() => {}).then(fn);
  tails.set(k, next);
  try { return await next; }
  finally { if (tails.get(k) === next) tails.delete(k); }
}

function bindWorkspacePaths(rootPath: string, workspaceId: string) {
  const workspaceRoot = resolve(rootPath);
  let rootRef: Promise<{ path: string; id: string }> | undefined;

  async function root() {
    return rootRef ??= (async () => {
      const path = await realpath(workspaceRoot);
      const stat = await lstat(path);
      if (!stat.isDirectory()) throw new Error("Workspace is not a directory");
      return { path, id: identity(stat) };
    })();
  }

  async function target(path: string) {
    const names = parts(path);
    const info = await root();
    if (identity(await lstat(info.path)) !== info.id || key(await realpath(info.path)) !== key(info.path)) throw new Error("Workspace identity changed");
    let full = info.path;
    for (const name of names) {
      full = join(full, name);
      const st = await lstat(full);
      if (st.isSymbolicLink() || key(await realpath(full)) !== key(full)) throw new Error("Symlinks or redirects are unavailable");
    }
    const canonical = await realpath(full);
    return { full: canonical, parentId: identity(await lstat(dirname(canonical))), path: relative(info.path, canonical).split(sep).join("/"), workspace: JSON.stringify([workspaceId, key(info.path), info.id]) };
  }

  async function read(path: string, guard: FilePilotGuard = {}) {
    current(guard);
    const t = await target(path);
    const s = await boundedSnapshot(t.full);
    const again = await target(path);
    if (key(again.full) !== key(t.full) || again.parentId !== t.parentId || version(await lstat(again.full)) !== version(s.stat)) throw new Error("File changed while being read");
    current(guard);
    return redactSecrets(asText(s.bytes));
  }
  return { root, target, read };
}

/** Pins a workspace before use; returns only a bounded read function, no edit/approval capability. */
export async function createGuardedWorkspaceReader(workspaceRoot: string) {
  const paths = bindWorkspacePaths(workspaceRoot, "guarded-worker");
  await paths.root();
  return paths.read;
}

/**
 * Default-off host boundary. Only read and prepare/commit a small existing-file edit.
 * Approval and undo are trusted UI actions, not tools exposed to the model.
 */
export function createWorkspaceFilePilot(options: WorkspaceFilePilotOptions) {
  const { enabled, workspaceId, now, effects } = options;
  const workspaceRoot = resolve(options.workspaceRoot);
  const checkpointDir = resolve(options.checkpointDir);
  const approvals = new ActionApprovalStore<Prepared>(now);
  const { root, target, read } = bindWorkspacePaths(workspaceRoot, workspaceId);

  function assertEnabled() {
    if (enabled !== true) throw new Error("Workspace file pilot is disabled");
    if (typeof workspaceId !== "string" || !/^[\w.:-]{1,128}$/.test(workspaceId)) throw new Error("Invalid workspace identity");
  }

  async function checkpointRoot() {
    const workspace = (await root()).path;
    function assertSeparate(dir: string) {
      const rel = relative(key(workspace), key(dir));
      if (!rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) throw new Error("Checkpoint directory must be outside the workspace");
    }
    assertSeparate(checkpointDir);
    // Validate the nearest existing parent before making any checkpoint directories.
    let parent = checkpointDir;
    for (;;) {
      try { assertSeparate(await realpath(parent)); break; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        const next = dirname(parent);
        if (next === parent) throw e;
        parent = next;
      }
    }
    await mkdir(checkpointDir, { recursive: true, mode: 0o700 });
    const dir = await realpath(checkpointDir);
    assertSeparate(dir);
    return dir;
  }

  async function runEffect(
    scope: RunCallScope,
    operation: "edit" | "undo",
    receiptId: string,
    verify: () => Promise<unknown>,
    check: () => void,
    replace: () => Promise<void>,
  ) {
    await verify();
    check();
    if (!effects) return replace();
    // Ensure intent is durable under the path lock, then recheck exactly what was approved.
    const intent = await effects.begin({ ...scope, operation });
    let dispatched = false;
    try {
      if (intent.assertActive) await intent.assertActive();
      await verify(); // A user may have changed the target while the ledger's async check was running.
      check();
      dispatched = true;
      await replace();
    } catch (error) {
      try { await intent.finish(dispatched ? "unknown" : "not_applied"); }
      catch { throw new Error("The file operation could not be recorded. Recovery is required; do not retry automatically."); }
      if (dispatched) throw new Error("File operation outcome is unknown. Recovery is required; do not retry automatically.");
      throw error;
    }
    try { await intent.finish("applied", receiptId); }
    catch { throw new Error("The file operation receipt could not be recorded. Recovery is required; do not retry automatically."); }
  }

  function inspectRecord(raw: string, expectedId: string): Record {
    const r = JSON.parse(raw) as Partial<Record>;
    if (r.id !== expectedId || typeof r.path !== "string" || typeof r.workspace !== "string"
        || typeof r.original !== "string" || typeof r.postIdentity !== "string"
        || typeof r.beforeSha256 !== "string" || !HEX.test(r.beforeSha256)
        || typeof r.afterSha256 !== "string" || !HEX.test(r.afterSha256)) throw new Error("Invalid file checkpoint");
    return r as Record;
  }

  return {
    async read(path: string, guard: FilePilotGuard = {}) {
      assertEnabled();
      return read(path, guard);
    },

    async prepareEdit(scope: RunCallScope, edit: FileEditPlan, guard: FilePilotGuard = {}): Promise<FileEditPreview> {
      assertEnabled(); current(guard);
      const { path, oldText, newText } = edit;
      const actualScope = { ...scope };
      if (effects?.assertCanMutate) { await effects.assertCanMutate(); current(guard); }
      if (typeof oldText !== "string" || typeof newText !== "string" || !oldText || oldText === newText
          || oldText.length + newText.length > MAX_DIFF_CHARS || oldText.includes("\0") || newText.includes("\0")) throw new Error("Expected one small, meaningful text edit");
      const t = await target(path);
      const s = await boundedSnapshot(t.full);
      const original = asText(s.bytes);
      const offset = original.indexOf(oldText);
      if (offset < 0 || original.indexOf(oldText, offset + 1) !== -1) throw new Error("Edit must match exactly once");
      const result = original.slice(0, offset) + newText + original.slice(offset + oldText.length);
      const after = Buffer.from(result, "utf8");
      if (after.length > MAX_BYTES || asText(after) !== result) throw new Error("Edited text is oversized or invalid");
      if (redactSecrets(original) !== original || redactSecrets(result) !== result) throw new Error("Sensitive text cannot be previewed by the pilot");
      const diff = { offset, removed: oldText, added: newText };
      const preDigest = sha(s.bytes);
      const preVersion = version(s.stat);
      const digest = sha(JSON.stringify([t.workspace, actualScope.runId, actualScope.callId, t.path, t.parentId, preDigest, preVersion, diff]));
      current(guard);
      const preview = approvals.stage(actualScope, digest, { path: t.path, before: s.bytes, after, preDigest, preVersion, parentId: t.parentId });
      return { ...preview, path: t.path, diff };
    },

    approve(scope: RunCallScope, proof: ApprovalProof) {
      assertEnabled();
      approvals.approve(scope, proof);
    },

    async commit(scope: RunCallScope, proof: ApprovalProof, guard: FilePilotGuard = {}): Promise<FileEditReceipt> {
      assertEnabled(); current(guard);
      const actualScope = { ...scope };
      const claim = approvals.claim(actualScope, proof);
      const check = () => { current(guard); claim.assertCurrent(); };
      const p = claim.value;
      try {
        const initial = await target(p.path);
        return await locked(initial.full, async () => {
          check();
          const same = async () => {
            const t = await target(p.path);
            if (key(t.full) !== key(initial.full) || t.parentId !== p.parentId) throw new Error("Approved file path changed");
            const s = await boundedSnapshot(t.full);
            if (version(s.stat) !== p.preVersion || sha(s.bytes) !== p.preDigest) throw new Error("Approved file has changed");
            return s;
          };
          const before = await same();
          check();
          if (effects?.assertCanMutate) { await effects.assertCanMutate(); check(); }
          const backupDir = await checkpointRoot();
          const id = randomUUID();
          const checkpoint = join(backupDir, `${id}.json`);
          const receipt = { id, path: p.path, beforeSha256: p.preDigest, afterSha256: sha(p.after) };
          check();
          const temp = await createTemp(dirname(initial.full), p.after, before.stat.mode);
          let backupTemp: string | undefined;
          let persisted = false;
          let committed = false;
          let dispatched = false;
          try {
            check();
            const record: Record = { ...receipt, workspace: initial.workspace, original: p.before.toString("base64"), postIdentity: identity(temp.stat) };
            await locked(join(backupDir, ".pilot-record-write-lock"), async () => {
              check();
              if ((await readdir(backupDir)).filter((n) => n.endsWith(".json")).length >= MAX_CHECKPOINTS) throw new Error("Pilot checkpoint capacity reached");
              const bytes = Buffer.from(JSON.stringify(record));
              backupTemp = (await createTemp(backupDir, bytes, 0o600)).path;
              check();
              await rename(backupTemp, checkpoint);
              persisted = true;
              if (sha((await boundedSnapshot(checkpoint, MAX_RECORD_BYTES)).bytes) !== sha(bytes)) throw new Error("File checkpoint could not be verified");
            });
            await runEffect(actualScope, "edit", id, same, check, async () => {
              dispatched = true;
              await rename(temp.path, initial.full);
              committed = true;
            });
            return receipt;
          } finally {
            if (!committed) {
              await unlink(temp.path).catch(() => {});
              if (persisted && (!effects || !dispatched)) await unlink(checkpoint).catch(() => {});
              else if (backupTemp) await unlink(backupTemp).catch(() => {});
            }
          }
        });
      } finally {
        claim.finish();
      }
    },

    async undo(receiptId: string, guard: FilePilotGuard = {}): Promise<void> {
      assertEnabled(); current(guard);
      if (!ID.test(receiptId)) throw new Error("Invalid checkpoint id");
      if (effects?.assertCanMutate) { await effects.assertCanMutate(); current(guard); }
      const path = join(await checkpointRoot(), `${receiptId}.json`);
      const record = inspectRecord(asText((await boundedSnapshot(path, MAX_RECORD_BYTES)).bytes), receiptId);
      const t = await target(record.path);
      if (t.workspace !== record.workspace) throw new Error("Checkpoint belongs to a different workspace");
      await locked(t.full, async () => {
        current(guard);
        const expectedPost = async () => {
          const again = await target(record.path);
          if (key(again.full) !== key(t.full) || again.parentId !== t.parentId) throw new Error("Cannot undo: file path changed");
          const s = await boundedSnapshot(t.full);
          if (identity(s.stat) !== record.postIdentity || sha(s.bytes) !== record.afterSha256) throw new Error("Cannot undo: file changed after the edit");
          return s;
        };
        const live = await expectedPost();
        const original = Buffer.from(record.original, "base64");
        if (original.length > MAX_BYTES || sha(original) !== record.beforeSha256) throw new Error("File checkpoint is unreadable");
        current(guard);
        const temp = await createTemp(dirname(t.full), original, live.stat.mode);
        try {
          await runEffect({ runId: randomUUID(), callId: randomUUID() }, "undo", receiptId, expectedPost, () => current(guard), () => rename(temp.path, t.full));
          await unlink(path).catch(() => {});
        } finally {
          await unlink(temp.path).catch(() => {});
        }
      });
    },

    cancelRun(runId: string) { approvals.cancelRun(runId); },
  };
}
