import { z } from "zod";
import type { ModeController, Tool } from "@coatcard/core";

export const PLAN_MAX_CHARS = 20_000;

export const exitPlanModeSchema = z.object({
  plan: z.string().trim().min(1).max(PLAN_MAX_CHARS).describe("The complete implementation plan in Markdown: what you will change, in which files, in what order, and how you will verify it."),
});
export type ExitPlanModeInput = z.infer<typeof exitPlanModeSchema>;

export const EXIT_PLAN_MODE_DESCRIPTION =
  "Plan mode only. Present your finished plan to the user for approval. Call it once you have explored enough (read-only tools, codebase search) and asked any needed questions with ask_user. " +
  "On approval the mode switches and you must carry out the plan immediately (keep a todo list with todo_write). If the user asks for changes, refine the plan and call this tool again.";

export const PLAN_APPROVED_TEXT = "The user approved the plan. Plan mode is over: execute the plan now, step by step, and keep a todo list with todo_write.";

/** exit_plan_mode: asks the user (ctx.reviewPlan) and switches the shared mode on approval. Advertised by the Agent only in plan mode. */
export function makeExitPlanModeTool(deps: { modes: ModeController }): Tool<ExitPlanModeInput> {
  return {
    name: "exit_plan_mode",
    description: EXIT_PLAN_MODE_DESCRIPTION,
    risk: "read",
    schema: exitPlanModeSchema,
    async run({ plan }, ctx) {
      if (deps.modes.get() !== "plan") throw new Error("Not in plan mode: there is nothing to approve. Just carry on with the task.");
      if (!ctx.reviewPlan) throw new Error("Nobody can review a plan here (headless). Present the plan in your reply in chat and ask the user to confirm before changing anything.");
      const r = await ctx.reviewPlan(plan);
      const feedback = typeof r?.feedback === "string" ? r.feedback.trim().slice(0, 2000) : "";
      if (r?.interrupted) return `Plan review ${r.interrupted === "expired" ? "timed out" : "was cancelled"}. The plan was not approved. Do not act on it or change modes yourself; report where review stopped.`;
      switch (r?.decision) {
        case "approve-auto-edit":
          deps.modes.set("auto-edit", "plan-approved");
          return `${PLAN_APPROVED_TEXT} Mode is now auto-edit: file edits in the workspace and read-only commands run without asking.${feedback ? ` User note: ${feedback}` : ""}`;
        case "approve-manual":
          deps.modes.set("manual", "plan-approved");
          return `${PLAN_APPROVED_TEXT} Mode is now manual: each write or command will ask the user for approval.${feedback ? ` User note: ${feedback}` : ""}`;
        case "revise":
          return `The user wants the plan revised${feedback ? `: "${feedback}"` : " (no details given: ask what to change with ask_user)"}. Still in plan mode: refine the plan accordingly and call exit_plan_mode again with the updated plan.`;
        default:
          return `The user rejected the plan${feedback ? `: "${feedback}"` : ""}. You are still in plan mode: do not change anything. Ask the user what they would like to change (ask_user), then present a new plan with exit_plan_mode.`;
      }
    },
  };
}
