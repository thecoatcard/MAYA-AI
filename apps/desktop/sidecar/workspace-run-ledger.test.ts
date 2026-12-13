import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_WORKSPACE_RUN_ENTRIES, WorkspaceRunLedger, type WorkspaceRunIntent } from "./workspace-run-ledger.js";

const rootDirs: string[] = [];
afterEach(async () => { for (const dir of rootDirs.splice(0)) await rm(dir, { force: true, recursive: true }); });
const intent: WorkspaceRunIntent = { runId: "raw-run-marker-credential-fake", callId: "raw-provider-call-fixture", surface: "voice", operation: "edit" };

async function fixture() {
  const t = await mkdtemp(join(tmpdir(), "coatcard-run-ledger-"));
  rootDirs.push(t);
  const root = join(t, "workspace");
  const userData = join(t, "profile");
  const metadata = join(root, ".coatcard");
  const lock = join(metadata, "workspace-run-ledger.lock");
  const file = join(root, "fixture.txt");
  await mkdir(root);
  await writeFile(file, "before");
  const owner = (profile = userData) => new WorkspaceRunLedger({ root, userData: profile, now: () => 1000 });
  const log = async () => {
    const dir = join(userData, "workspace-run-ledgers");
    return join(dir, (await readdir(dir))[0]);
  };
  return { t, root, userData, metadata, lock, file, owner, log };
}

describe("workspace file-effect run ledger", () => {
  it("syncs metadata for a known outcome, redacts caller identifiers, and rejects replay", async () => {
    const s = await fixture();
    const a = s.owner();
    expect(await a.status()).toEqual({ blocked: false, entries: [] });
    const { attemptId } = await a.begin(intent);
    expect(await a.status()).toMatchObject({ blocked: true, blockedReason: "running", entries: [{ attemptId, status: "running", operation: "edit", surface: "voice" }] });
    await a.assertActive(attemptId);
    const receiptId = randomUUID();
    await a.finish(attemptId, { outcome: "applied", receiptId });
    const raw = await readFile(await s.log(), "utf8");
    expect(raw).not.toContain(intent.runId);
    expect(raw).not.toContain(intent.callId);
    expect(raw).not.toContain(s.root);
    expect(raw).not.toContain("fixture.txt");
    expect(raw).not.toContain("before");
    expect(raw).not.toContain("approval");

    const reopened = s.owner();
    expect(await reopened.status()).toMatchObject({ blocked: false, entries: [{ attemptId, status: "applied", receiptId, startedAt: 1000, finishedAt: 1000 }] });
    await expect(reopened.begin(intent)).rejects.toThrow(/already has a run-ledger record/);
    const undo = await reopened.begin({ ...intent, operation: "undo", callId: "trusted-new-undo-call" });
    await reopened.finish(undo.attemptId, { outcome: "not_applied" });
    await expect(readFile(s.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("permits only one effect claim across independently configured profiles", async () => {
    const s = await fixture();
    const a = s.owner();
    const b = s.owner(join(s.t, "second-profile"));
    const contenders = await Promise.allSettled([a.begin(intent), b.begin(intent)]);
    expect(contenders.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const firstWon = contenders[0].status === "fulfilled";
    const [winner, other] = firstWon ? [a, b] : [b, a];
    const issued = contenders[firstWon ? 0 : 1] as PromiseFulfilledResult<{ attemptId: string }>;
    expect(await other.status()).toMatchObject({ blocked: true, blockedReason: "owner_uncertain" });
    await expect(other.begin({ ...intent, callId: "more" })).rejects.toThrow();
    const marker = await readFile(s.lock, "utf8");
    expect(marker).toBe(issued.value.attemptId + "\n");
    await winner.finish(issued.value.attemptId, { outcome: "not_applied" });
    const next = await other.begin({ ...intent, callId: "fresh" });
    expect(next.attemptId).not.toBe(issued.value.attemptId);
    await other.finish(next.attemptId, { outcome: "not_applied" });
  });

  it.each([false, true])("reports an unmatched intent as unknown without replay (effect reached: %s)", async (effectReached) => {
    const s = await fixture();
    const attempt = await s.owner().begin(intent);
    if (effectReached) await writeFile(s.file, "after");
    const reopened = s.owner();
    expect(await reopened.status()).toMatchObject({ blocked: true, blockedReason: "unknown_outcome", entries: [{ ...attempt, status: "outcome_unknown" }] });
    await expect(reopened.begin({ ...intent, callId: "do-not-retry" })).rejects.toThrow(/recovery/);
    await expect(reopened.finish(attempt.attemptId, { outcome: "not_applied" })).rejects.toThrow(/interrupted/);
    expect(await readFile(s.file, "utf8")).toBe(effectReached ? "after" : "before");
    expect(await readFile(s.lock, "utf8")).toBe(attempt.attemptId + "\n");
  });

  it("keeps orphaned claims before any intent or after a terminal receipt", async () => {
    const a = await fixture();
    await mkdir(a.metadata);
    await writeFile(a.lock, "partially-written-owner-claim");
    expect(await a.owner().status()).toEqual({ blocked: true, blockedReason: "owner_uncertain", entries: [] });
    await expect(a.owner().begin(intent)).rejects.toThrow(/recovery/);
    expect(await readFile(a.lock, "utf8")).toBe("partially-written-owner-claim");

    const b = await fixture();
    const owner = b.owner();
    const { attemptId } = await owner.begin(intent);
    await owner.finish(attemptId, { outcome: "applied", receiptId: randomUUID() });
    // Model a crash after the synced receipt and before its owner marker was removed.
    await writeFile(b.lock, attemptId + "\n");
    expect(await b.owner().status()).toMatchObject({ blocked: true, blockedReason: "owner_uncertain", entries: [{ attemptId, status: "applied" }] });
    await expect(b.owner().begin({ ...intent, callId: "fresh" })).rejects.toThrow(/recovery/);
    expect(await readFile(b.lock, "utf8")).toBe(attemptId + "\n");
  });

  it("poisons a refused receipt write, preserves the owner marker, and reports unknown on restart", async () => {
    const s = await fixture();
    const a = s.owner();
    const { attemptId } = await a.begin(intent);
    const log = await s.log();
    const original = log + ".fixture-saved";
    await rename(log, original);
    await writeFile(log, "unrelated replacement\n");
    await expect(a.finish(attemptId, { outcome: "applied", receiptId: randomUUID() })).rejects.toThrow(/recovery/);
    expect(await readFile(log, "utf8")).toBe("unrelated replacement\n");
    await rm(log);
    await rename(original, log);
    expect(await a.status()).toMatchObject({ blocked: true, blockedReason: "ledger_unavailable", entries: [{ attemptId, status: "outcome_unknown" }] });
    expect(await s.owner().status()).toMatchObject({ blocked: true, blockedReason: "unknown_outcome" });
    expect(await readFile(s.lock, "utf8")).toBe(attemptId + "\n");
  });

  it("does not delete a replacement claim even when it copies the owner ID", async () => {
    const s = await fixture();
    const a = s.owner();
    const { attemptId } = await a.begin(intent);
    await rename(s.lock, s.lock + ".fixture-saved");
    await writeFile(s.lock, attemptId + "\n");
    await expect(a.assertActive(attemptId)).rejects.toThrow(/Recovery is required/);
    await expect(a.finish(attemptId, { outcome: "applied", receiptId: randomUUID() })).rejects.toThrow(/interrupted/);
    expect(await readFile(s.lock, "utf8")).toBe(attemptId + "\n");
    expect(await s.owner().status()).toMatchObject({ blocked: true, blockedReason: "unknown_outcome" });
  });

  it("fails the directory identity check even if the same marker inode is moved into its replacement", async () => {
    const s = await fixture();
    const a = s.owner();
    const { attemptId } = await a.begin(intent);
    const moved = s.metadata + ".fixture-saved";
    await rename(s.metadata, moved);
    await mkdir(s.metadata);
    await rename(join(moved, "workspace-run-ledger.lock"), s.lock);
    await expect(a.finish(attemptId, { outcome: "applied" })).rejects.toThrow(/recovery/);
    expect(await readFile(s.lock, "utf8")).toBe(attemptId + "\n");
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked metadata directory without touching its target", async () => {
    const s = await fixture();
    const outside = join(s.t, "outside-metadata");
    await mkdir(outside);
    await symlink(outside, s.metadata, "dir");
    expect(await s.owner().status()).toMatchObject({ blocked: true, blockedReason: "owner_uncertain" });
    await expect(s.owner().begin(intent)).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  it("holds further writes when the bounded journal fills without deleting receipts", async () => {
    const s = await fixture();
    const a = s.owner();
    const first = await a.begin(intent);
    await a.finish(first.attemptId, { outcome: "applied", receiptId: randomUUID() });
    const log = await s.log();
    const rows: string[] = [];
    for (let i = 1; i < MAX_WORKSPACE_RUN_ENTRIES; i++) {
      const attemptId = randomUUID();
      rows.push(JSON.stringify({ v: 1, kind: "intent", attemptId, runKey: "0".repeat(64), callKey: i.toString(16).padStart(64, "0"), surface: "voice", operation: "edit", startedAt: 1000 }));
      rows.push(JSON.stringify({ v: 1, kind: "finish", attemptId, finishedAt: 1000, outcome: "not_applied" }));
    }
    await appendFile(log, rows.join("\n") + "\n");
    const status = await s.owner().status();
    expect(status).toMatchObject({ blocked: true, blockedReason: "capacity" });
    expect(status.entries).toHaveLength(MAX_WORKSPACE_RUN_ENTRIES);
    expect(status.entries[0]).toMatchObject({ ...first, status: "applied" });
    await expect(s.owner().begin({ ...intent, callId: "cannot-grow" })).rejects.toThrow(/ledger is full/);
    await expect(readFile(s.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a corrupt tail without dropping the verified prefix or permitting new writes", async () => {
    const s = await fixture();
    const a = s.owner();
    const { attemptId } = await a.begin(intent);
    await a.finish(attemptId, { outcome: "unknown" });
    await appendFile(await s.log(), '{"v":1,"kind":"finish"');
    const reopened = s.owner();
    expect(await reopened.status()).toMatchObject({ blocked: true, blockedReason: "ledger_unavailable", entries: [{ attemptId, status: "outcome_unknown" }] });
    await expect(reopened.begin({ ...intent, callId: "retry" })).rejects.toThrow(/recovery/);
    expect(await readFile(s.lock, "utf8")).toBe(attemptId + "\n");
  });
});
