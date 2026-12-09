import { describe, expect, it } from "vitest";
import { Agent, ModeController, Permissions, ToolRegistry, type Message, type ModelProvider, type PlanReview } from "@coatcard/core";
import { makeExitPlanModeTool, PLAN_MAX_CHARS } from "./plan.js";

function run(modes: ModeController, review?: (plan: string) => Promise<PlanReview>, plan: any = "1. do it") {
  let n = 0;
  const model: ModelProvider = {
    async generate(req): Promise<Message> {
      if (n++ === 0) return { role: "model", parts: [{ type: "call", id: "p", name: "exit_plan_mode", args: { plan } }] };
      const r = req.messages.flatMap((m) => m.parts).find((p) => p.type === "result") as any;
      return { role: "model", parts: [{ type: "text", text: `${r.isError ? "ERR:" : ""}${r.output}` }] };
    },
  };
  const a = new Agent({ model, tools: new ToolRegistry([makeExitPlanModeTool({ modes })]), permissions: new Permissions(async () => "deny", ["read"], { modes }), system: "", compaction: false, ctx: { cwd: ".", reviewPlan: review } });
  return a.send("plan it");
}

describe("exit_plan_mode", () => {
  it("approve-auto-edit switches mode and tells the model to execute", async () => {
    const m = new ModeController("plan"); const reasons: any[] = [];
    m.subscribe((mode, reason) => reasons.push([mode, reason]));
    const out = await run(m, async (p) => { expect(p).toBe("1. do it"); return { decision: "approve-auto-edit" }; });
    expect(m.get()).toBe("auto-edit");
    expect(reasons).toEqual([["auto-edit", "plan-approved"]]);
    expect(out).toMatch(/execute the plan now/);
    expect(out).toMatch(/todo/);
  });
  it("approve-manual switches to manual", async () => {
    const m = new ModeController("plan");
    await run(m, async () => ({ decision: "approve-manual" }));
    expect(m.get()).toBe("manual");
  });
  it("revise returns feedback and stays in plan mode", async () => {
    const m = new ModeController("plan");
    const out = await run(m, async () => ({ decision: "revise", feedback: "add tests" }));
    expect(m.get()).toBe("plan");
    expect(out).toContain("add tests");
    expect(out).toMatch(/call exit_plan_mode again/);
  });
  it("reject stays in plan mode and tells the model to ask", async () => {
    const m = new ModeController("plan");
    const out = await run(m, async () => ({ decision: "reject", feedback: "too big" }));
    expect(m.get()).toBe("plan");
    expect(out).toMatch(/rejected/); expect(out).toMatch(/ask_user/);
  });
  it("headless (no ctx.reviewPlan) is an error telling the model to present the plan in chat", async () => {
    const m = new ModeController("plan");
    const out = await run(m);
    expect(out).toMatch(/^ERR:.*in chat/);
    expect(m.get()).toBe("plan");
  });
  it("validates plan length (1..20000)", async () => {
    const m = new ModeController("plan");
    expect(await run(m, async () => ({ decision: "approve-manual" }), "")).toMatch(/^ERR:Invalid arguments/);
    expect(await run(m, async () => ({ decision: "approve-manual" }), "x".repeat(PLAN_MAX_CHARS + 1))).toMatch(/^ERR:Invalid arguments/);
    expect(m.get()).toBe("plan");
  });
});
