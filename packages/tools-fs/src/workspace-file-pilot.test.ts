import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspaceFilePilot, type WorkspaceFilePilotOptions } from "./workspace-file-pilot.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
const scope = { runId: "run-1", callId: "call-1" };
const edit = { path: "example.txt", oldText: "before", newText: "after" };

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "coatcard-file-pilot-"));
  temporary.push(dir);
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const path = join(workspace, edit.path);
  await writeFile(path, "Test: before.\r\n");
  let time = 1_000;
  const options: WorkspaceFilePilotOptions = {
    enabled: true, workspaceId: "a", workspaceRoot: workspace, checkpointDir: join(dir, "receipts"), now: () => time,
  };
  return { dir, workspace, path, options, pilot: createWorkspaceFilePilot(options), tick: (ms: number) => { time += ms; } };
}

describe("workspace file pilot", () => {
  it("defaults off, then previews one edit, consumes approval once, and undoes from a durable receipt", async () => {
    const f = await fixture();
    const off = createWorkspaceFilePilot({ ...f.options, enabled: undefined });
    await expect(off.read(edit.path)).rejects.toThrow("disabled");
    expect(await f.pilot.read(edit.path)).toBe("Test: before.\r\n");
    const preview = await f.pilot.prepareEdit(scope, edit);
    expect(preview).toMatchObject({ path: edit.path, diff: { offset: 6, removed: "before", added: "after" } });
    await expect(f.pilot.commit(scope, preview)).rejects.toThrow("not granted");
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
    f.pilot.approve(scope, preview);
    const receipt = await f.pilot.commit(scope, preview);
    expect(await readFile(f.path, "utf8")).toBe("Test: after.\r\n");
    await expect(f.pilot.commit(scope, preview)).rejects.toThrow("stale");
    await createWorkspaceFilePilot(f.options).undo(receipt.id);
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
  });

  it("rejects proofs for a different workspace, call, run, digest, or expired preview", async () => {
    const f = await fixture();
    const preview = await f.pilot.prepareEdit(scope, edit);
    const other = createWorkspaceFilePilot({ ...f.options, workspaceId: "b" });
    expect(() => other.approve(scope, preview)).toThrow("Invalid");
    expect(() => f.pilot.approve({ ...scope, callId: "different" }, preview)).toThrow("Invalid");
    expect(() => f.pilot.approve({ ...scope, runId: "different" }, preview)).toThrow("Invalid");
    expect(() => f.pilot.approve(scope, { ...preview, digest: "0".repeat(64) })).toThrow("Invalid");
    f.pilot.approve(scope, preview);
    f.tick(120_000);
    await expect(f.pilot.commit(scope, preview)).rejects.toThrow("expired");
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
  });

  it("does not replay or overwrite a file edited after approval, and rejects unsafe undo", async () => {
    const f = await fixture();
    const p = await f.pilot.prepareEdit(scope, edit);
    f.pilot.approve(scope, p);
    await writeFile(f.path, "Unrelated: before.");
    await expect(f.pilot.commit(scope, p)).rejects.toThrow("Approved file has changed");
    expect(await readFile(f.path, "utf8")).toBe("Unrelated: before.");
    const second = await f.pilot.prepareEdit(scope, edit);
    f.pilot.approve(scope, second);
    const receipt = await f.pilot.commit(scope, second);
    await writeFile(f.path, "changed by the owner");
    await expect(f.pilot.undo(receipt.id)).rejects.toThrow("Cannot undo");
    expect(await readFile(f.path, "utf8")).toBe("changed by the owner");
  });

  it("honors cancellation, generation changes, and aborted host signals without mutating the file", async () => {
    const f = await fixture();
    const p = await f.pilot.prepareEdit(scope, edit);
    f.pilot.approve(scope, p);
    const job = f.pilot.commit(scope, p);
    f.pilot.cancelRun(scope.runId);
    await expect(job).rejects.toThrow("current");
    const next = await f.pilot.prepareEdit(scope, edit);
    f.pilot.approve(scope, next);
    await expect(f.pilot.commit(scope, next, { signal: AbortSignal.abort() })).rejects.toThrow("current");
    let checks = 0;
    await expect(f.pilot.commit(scope, next, { isCurrent: () => ++checks < 4 })).rejects.toThrow("current");
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
  });

  it("checks generation again after the checkpoint is saved and immediately before mutation", async () => {
    const f = await fixture();
    const p = await f.pilot.prepareEdit(scope, edit);
    f.pilot.approve(scope, p);
    let reachedPersistedCheckpoint = false;
    await expect(f.pilot.commit(scope, p, { isCurrent: () => {
      reachedPersistedCheckpoint ||= existsSync(f.options.checkpointDir)
        && readdirSync(f.options.checkpointDir).some((name) => name.endsWith(".json"));
      return !reachedPersistedCheckpoint;
    } })).rejects.toThrow("current");
    expect(reachedPersistedCheckpoint).toBe(true);
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
    expect(readdirSync(f.options.checkpointDir)).toEqual([]);
  });

  it("serializes concurrent approved mutations of the same pre-image", async () => {
    const f = await fixture();
    const next = { ...scope, callId: "call-2" };
    const first = await f.pilot.prepareEdit(scope, edit);
    const second = await f.pilot.prepareEdit(next, { ...edit, newText: "second" });
    f.pilot.approve(scope, first);
    f.pilot.approve(next, second);
    const results = await Promise.allSettled([f.pilot.commit(scope, first), f.pilot.commit(next, second)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.reason).toMatchObject({ message: "Approved file has changed" });
    expect(["Test: after.\r\n", "Test: second.\r\n"]).toContain(await readFile(f.path, "utf8"));
  });

  it("fails closed without an external checkpoint store, and blocks non-bounded paths", async () => {
    const f = await fixture();
    const broken = createWorkspaceFilePilot({ ...f.options, checkpointDir: f.path });
    const p = await broken.prepareEdit(scope, edit);
    broken.approve(scope, p);
    await expect(broken.commit(scope, p)).rejects.toThrow("outside the workspace");
    const notDir = join(f.dir, "not-a-directory");
    await writeFile(notDir, "no");
    const noPersistence = createWorkspaceFilePilot({ ...f.options, checkpointDir: notDir });
    const q = await noPersistence.prepareEdit(scope, edit);
    noPersistence.approve(scope, q);
    await expect(noPersistence.commit(scope, q)).rejects.toThrow();
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
    await expect(f.pilot.read("../outside.txt")).rejects.toThrow("Invalid");
    await expect(f.pilot.read("example.txt:alternate-stream")).rejects.toThrow("Invalid");
    await expect(f.pilot.read(".coatcard/skills/config")).rejects.toThrow("protected");
    await writeFile(join(f.workspace, "large.txt"), Buffer.alloc(32 * 1024 + 1, 32));
    await expect(f.pilot.read("large.txt")).rejects.toThrow("large");
  });

  it.skipIf(process.platform === "win32")("does not traverse a symlink even when its post-image would match", async () => {
    const f = await fixture();
    const link = join(f.workspace, "link");
    await symlink(f.dir, link, "dir");
    await expect(f.pilot.read("link/workspace/example.txt")).rejects.toThrow("Symlinks");
  });
});
