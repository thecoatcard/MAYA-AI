import { describe, expect, it, vi } from "vitest";
import { PlanBroker } from "./plans.js";

describe("plan review trace", () => {
  it("keeps revision and subsequent approval on their own IDs without echoing plan text or feedback", async () => {
    const emit = vi.fn();
    const broker = new PlanBroker(emit);
    const review = broker.reviewer("text", { turnId: () => "turn-fixture" });
    const first = review("fixture draft");
    const initial = emit.mock.calls[0][1];
    broker.reply({ id: initial.id, decision: "revise", feedback: "fixture feedback" });
    const second = review("second fixture draft");
    const revised = emit.mock.calls[2][1];
    broker.reply({ id: revised.id, decision: "approve-manual" });
    await expect(first).resolves.toMatchObject({ decision: "revise", feedback: "fixture feedback" });
    await expect(second).resolves.toMatchObject({ decision: "approve-manual" });
    expect(emit.mock.calls[1]).toEqual(["plan.resolved", { id: initial.id, turnId: "turn-fixture", decision: "revise", resolvedAt: expect.any(String) }]);
    expect(emit.mock.calls[3]).toEqual(["plan.resolved", { id: revised.id, turnId: "turn-fixture", decision: "approve-manual", resolvedAt: expect.any(String) }]);
    expect(() => broker.reply({ id: initial.id, decision: "approve-auto-edit" })).toThrow("unknown plan id");
  });

  it("expires the same scoped request without treating timeout as consent or user rejection", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const broker = new PlanBroker(emit, { maxWaitMs: 10 });
      const pending = broker.reviewer("task", { taskId: "task-fixture" })("fixture");
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toMatchObject({ decision: "reject", interrupted: "expired" });
      const id = emit.mock.calls[0][1].id;
      expect(emit).toHaveBeenCalledWith("plan.resolved", { id, taskId: "task-fixture", decision: "expired", resolvedAt: expect.any(String) });
      expect(emit).toHaveBeenCalledWith("plan.cancel", { id, taskId: "task-fixture" });
    } finally { vi.useRealTimers(); }
  });
});
