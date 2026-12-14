import { randomUUID } from "node:crypto";

export interface RunCallScope { readonly runId: string; readonly callId: string }
export interface ApprovalProof { readonly id: string; readonly digest: string }

interface Entry<T> {
  scope: RunCallScope;
  proof: ApprovalProof;
  expiresAt: number;
  state: "pending" | "approved" | "claimed";
  value: T;
}

/** One workspace instance owns this in-memory, host-only approval store. No approval survives process restart. */
export class ActionApprovalStore<T> {
  private readonly entries = new Map<string, Entry<T>>();
  constructor(private readonly now = Date.now, private readonly ttlMs = 120_000) {}

  stage(scope: RunCallScope, digest: string, value: T): ApprovalProof & { expiresAt: number } {
    if (typeof scope.runId !== "string" || typeof scope.callId !== "string" || typeof digest !== "string"
        || !/^[\w.:-]{1,128}$/.test(scope.runId) || !/^[\w.:-]{1,128}$/.test(scope.callId) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid approval scope or digest");
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(id);
    if (this.entries.size >= 64) throw new Error("Too many pending approvals");
    for (const entry of this.entries.values()) {
      if (entry.scope.runId === scope.runId && entry.scope.callId === scope.callId) throw new Error("Tool call already has an approval");
    }
    const proof = { id: randomUUID(), digest };
    const expiresAt = now + this.ttlMs;
    this.entries.set(proof.id, { scope: { ...scope }, proof, expiresAt, value, state: "pending" });
    return { ...proof, expiresAt };
  }

  private match(scope: RunCallScope, proof: ApprovalProof): Entry<T> {
    const entry = this.entries.get(proof.id);
    if (!entry || entry.expiresAt <= this.now()
        || entry.proof.digest !== proof.digest
        || entry.scope.runId !== scope.runId || entry.scope.callId !== scope.callId) {
      throw new Error("Invalid, stale, or expired approval");
    }
    return entry;
  }

  approve(scope: RunCallScope, proof: ApprovalProof): void {
    const entry = this.match(scope, proof);
    if (entry.state !== "pending") throw new Error("Approval already answered");
    entry.state = "approved";
  }

  claim(scope: RunCallScope, proof: ApprovalProof): { value: T; assertCurrent(): void; finish(): void } {
    const entry = this.match(scope, proof);
    if (entry.state !== "approved") throw new Error("Approval was not granted or already used");
    entry.state = "claimed";
    const id = entry.proof.id;
    return {
      value: entry.value,
      assertCurrent: () => {
        if (this.entries.get(id) !== entry || entry.expiresAt <= this.now()) throw new Error("Approval is no longer current");
      },
      finish: () => { if (this.entries.get(id) === entry) this.entries.delete(id); },
    };
  }

  cancelRun(runId: string): void {
    for (const [id, entry] of this.entries) if (entry.scope.runId === runId) this.entries.delete(id);
  }
}
