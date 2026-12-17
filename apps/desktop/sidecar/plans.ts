import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PlanReview } from "@coatcard/core";
import type { QOrigin } from "./questions.js";

export const PLAN_LIMITS = { pending: 3, maxWaitMs: 24 * 60 * 60 * 1000, plan: 20_000, feedback: 2000, id: 100 };

/** plan.reply params. */
export const planReplySchema = z.object({
  id: z.string().min(1).max(PLAN_LIMITS.id),
  decision: z.enum(["approve-auto-edit", "approve-manual", "revise", "reject"]),
  feedback: z.string().max(PLAN_LIMITS.feedback).optional(),
});
export type PlanReply = z.infer<typeof planReplySchema>;

type PlanTraceDecision = PlanReply["decision"] | "cancelled" | "expired";
interface Pending { origin: QOrigin; taskId?: string; turnId?: string; resolve: (r: PlanReview) => void; timer?: ReturnType<typeof setTimeout> }

/** exit_plan_mode approvals: emits plan.request / plan.cancel, resolves with the UI's decision. Never leaves the agent hanging. */
export class PlanBroker {
  private pending = new Map<string, Pending>();
  constructor(private emit: (event: string, data: unknown) => void, private o: { maxPending?: number; maxWaitMs?: number; onAsked?: (id: string, taskId?: string) => void; onSettled?: (id: string, decision: string, taskId?: string) => void } = {}) {}

  get size(): number { return this.pending.size; }
  count(taskId: string): number { let n = 0; for (const p of this.pending.values()) if (p.taskId === taskId) n++; return n; }

  /** Bind an origin + turn-id getter: the function handed to tools as ctx.reviewPlan. */
  reviewer(origin: QOrigin, o: { taskId?: string; turnId?: () => string | undefined } = {}): (plan: string) => Promise<PlanReview> {
    return (plan) => this.review(origin, plan, o.taskId, o.turnId?.());
  }

  private review(origin: QOrigin, plan: string, taskId?: string, turnId?: string): Promise<PlanReview> {
    if (this.pending.size >= (this.o.maxPending ?? PLAN_LIMITS.pending)) return Promise.resolve({ decision: "reject", feedback: "Too many plan reviews are already pending." });
    const id = randomUUID();
    return new Promise<PlanReview>((resolve) => {
      const p: Pending = { origin, taskId, turnId, resolve };
      p.timer = setTimeout(() => this.settle(id, { decision: "reject", feedback: "Plan review timed out." }, "expired"), this.o.maxWaitMs ?? PLAN_LIMITS.maxWaitMs);
      p.timer.unref?.();
      this.pending.set(id, p);
      this.o.onAsked?.(id, taskId);
      this.emit("plan.request", { id, ...(turnId ? { turnId } : {}), ...(taskId ? { taskId } : {}), plan: plan.slice(0, PLAN_LIMITS.plan), requestedAt: new Date().toISOString() });
    });
  }

  private settle(id: string, r: PlanReview, outcome: PlanTraceDecision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const scope = { id, ...(p.turnId ? { turnId: p.turnId } : {}), ...(p.taskId ? { taskId: p.taskId } : {}) };
    this.emit("plan.resolved", { ...scope, decision: outcome, resolvedAt: new Date().toISOString() });
    if (outcome === "expired" || outcome === "cancelled") {
      this.emit("plan.cancel", scope); // compatibility with clients that only handle cancellation
      p.resolve({ ...r, interrupted: outcome });
    } else p.resolve(r);
    this.o.onSettled?.(id, outcome, p.taskId);
    return true;
  }

  /** The UI's decision. Throws for unknown/duplicate ids; `revise` needs feedback. */
  reply(r: PlanReply): void {
    if (!this.pending.has(r.id)) throw new Error("unknown plan id"); // unknown or already answered (duplicate)
    const feedback = r.feedback?.trim();
    if (r.decision === "revise" && !feedback) throw new Error("revise requires feedback");
    this.settle(r.id, { decision: r.decision, ...(feedback ? { feedback } : {}) }, r.decision);
  }

  /** Abandon pending reviews (all, or of one origin / task): the tool sees a rejection; the UI is told to drop the card. */
  cancel(origin?: QOrigin, taskId?: string): void {
    for (const [id, p] of [...this.pending]) {
      if (origin && p.origin !== origin) continue;
      if (taskId && p.taskId !== taskId) continue;
      this.settle(id, { decision: "reject", feedback: "Plan review was cancelled." }, "cancelled");
    }
  }
}
