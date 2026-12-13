import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspaceFilePilot, type FilePilotEffects, type WorkspaceFilePilotOptions } from "./workspace-file-pilot.js";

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
  it("persists intent before the edit/undo effect and finishes only after the corresponding bytes are in place", async () => {
    const f = await fixture();
    const seen: unknown[] = [];
    const effects: FilePilotEffects = { begin: async (intent) => {
      seen.push([intent, await readFile(f.path, "utf8")]);
      return { finish: async (outcome, id) => { seen.push([outcome, id, await readFile(f.path, "utf8")]); } };
    } };
    const pilot = createWorkspaceFilePilot({ ...f.options, effects });
    const preview = await pilot.prepareEdit(scope, edit);
    pilot.approve(scope, preview);
    const receipt = await pilot.commit(scope, preview);
    await pilot.undo(receipt.id);
    expect(seen).toEqual([
      [{ ...scope, operation: "edit" }, "Test: before.\r\n"],
      ["applied", receipt.id, "Test: after.\r\n"],
      [{ operation: "undo", runId: expect.any(String), callId: expect.any(String) }, "Test: after.\r\n"],
      ["applied", receipt.id, "Test: before.\r\n"],
    ]);
  });

  it("rechecks scope and pre-image after intent sync without writing after cancel or an intervening edit", async () => {
    for (const change of ["cancel", "owner edit", "edit during ledger check"] as const) {
      const f = await fixture();
      const controller = new AbortController();
      const done: unknown[] = [];
      const pilot = createWorkspaceFilePilot({ ...f.options, effects: { begin: async () => {
        if (change === "cancel") controller.abort();
        else if (change === "owner edit") await writeFile(f.path, "owner text");
        return {
          assertActive: async () => { if (change === "edit during ledger check") await writeFile(f.path, "owner text"); },
          finish: async (outcome) => { done.push(outcome); },
        };
      } } });
      const preview = await pilot.prepareEdit(scope, edit);
      pilot.approve(scope, preview);
      await expect(pilot.commit(scope, preview, { signal: controller.signal })).rejects.toThrow(change === "cancel" ? "current" : "changed");
      expect(await readFile(f.path, "utf8")).toBe(change === "cancel" ? "Test: before.\r\n" : "owner text");
      expect(done).toEqual(["not_applied"]);
      expect(readdirSync(f.options.checkpointDir)).toEqual([]);
    }
  });

  it("fails closed if intent cannot persist and never reports success if an applied edit has no durable receipt", async () => {
    const f = await fixture();
    const failStart = createWorkspaceFilePilot({ ...f.options, effects: { begin: async () => { throw Error("intent sync failed"); } } });
    const early = await failStart.prepareEdit(scope, edit);
    failStart.approve(scope, early);
    await expect(failStart.commit(scope, early)).rejects.toThrow("intent sync failed");
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");

    let receiptId: string | undefined, blocked = false;
    const failFinish = createWorkspaceFilePilot({ ...f.options, effects: {
      assertCanMutate: async () => { if (blocked) throw Error("Recovery required"); },
      begin: async () => ({ finish: async (outcome, id) => {
        expect(outcome).toBe("applied");
        receiptId = id;
        blocked = true;
        throw Error("receipt sync failed");
      } }),
    } });
    const later = await failFinish.prepareEdit(scope, edit);
    failFinish.approve(scope, later);
    await expect(failFinish.commit(scope, later)).rejects.toThrow("Recovery is required");
    expect(await readFile(f.path, "utf8")).toBe("Test: after.\r\n");
    expect(receiptId).toBeTruthy();
    await expect(failFinish.undo(receiptId!)).rejects.toThrow("Recovery required");
    await expect(failFinish.prepareEdit({ ...scope, callId: "retry" }, { ...edit, oldText: "after", newText: "unwanted" })).rejects.toThrow("Recovery required");
    expect(await readFile(f.path, "utf8")).toBe("Test: after.\r\n");
  });
  it("does not dispatch if durable ownership is replaced after intent persistence", async () => {
    const f = await fixture();
    const seen: string[] = [];
    const pilot = createWorkspaceFilePilot({ ...f.options, effects: { begin: async () => ({
      assertActive: async () => { throw Error("Workspace owner changed"); },
      finish: async (outcome) => { seen.push(outcome); },
    }) } });
    const preview = await pilot.prepareEdit(scope, edit);
    pilot.approve(scope, preview);
    await expect(pilot.commit(scope, preview)).rejects.toThrow("Workspace owner changed");
    expect(seen).toEqual(["not_applied"]);
    expect(await readFile(f.path, "utf8")).toBe("Test: before.\r\n");
  });
});
