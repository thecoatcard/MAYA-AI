import { applyPatch, touchedPaths, type ApprovedBy, type FeedbackScope, type Permissions } from "./permissions.js";
import { redactSecrets } from "./redact.js";
import type { ToolRegistry } from "./registry.js";
import type { ToolContext } from "./types.js";

export const TOOL_DENIED_MESSAGE = "User denied this action.";

export type ToolExecution =
  | { status: "success"; output: string; approvedBy?: ApprovedBy; editedFields?: string[]; checkpointFailed?: boolean }
  | { status: "denied" | "error"; message: string; approvedBy?: ApprovedBy }
  | { status: "revised"; scope: FeedbackScope; feedback: string };

interface ToolExecutionOptions {
  tools: ToolRegistry;
  permissions: Permissions;
  /** Surface-level availability checks run after schema validation. */
  blocked?: (name: string) => string | undefined;
  onStatus?: (args: unknown, status: "run" | "denied" | "error") => void;
  onWarning?: (message: string) => void;
}

/** Runs registered tools independently of the model turn, transcript, and presentation. */
export class ToolExecutor {
  private permissionTail: Promise<unknown> = Promise.resolve();

  async execute(call: { name: string; args: unknown }, ctx: ToolContext, options: ToolExecutionOptions): Promise<ToolExecution> {
    const { tools, permissions, onStatus } = options;
    const fail = (message: string, status: "denied" | "error", approvedBy?: ApprovedBy): ToolExecution => {
      onStatus?.(call.args, status);
      return { status, message, approvedBy };
    };
    const tool = tools.get(call.name);
    if (!tool) return fail(`Unknown tool: ${call.name}`, "error");
    const parsed = tool.schema.safeParse(call.args);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.message}`, "error");
    const blocked = options.blocked?.(tool.name);
    if (blocked) return fail(blocked, "error");

    // Keep previews and permission prompts serialized, not tool execution.
    const gate = this.permissionTail.then(async () => {
      let preview;
      if (tool.preview && (permissions.needsApproval?.(tool, parsed.data, ctx) ?? true)) {
        try { preview = await tool.preview(parsed.data, ctx); } catch { preview = undefined; }
      }
      return permissions.decide(tool, parsed.data, preview, ctx);
    });
    this.permissionTail = gate.catch(() => {});
    const outcome = await gate;
    if (!outcome.allowed) {
      if (outcome.blocked) return fail(outcome.blocked, "error");
      if (outcome.revise) return { status: "revised", scope: outcome.revise.scope, feedback: outcome.revise.text };
      return fail(TOOL_DENIED_MESSAGE, "denied");
    }

    let args = parsed.data;
    let editedFields: string[] | undefined;
    if (outcome.patch) {
      const ap = applyPatch(tool, parsed.data, outcome.patch);
      if (!ap.ok) return fail(ap.error, "error");
      args = ap.args;
      editedFields = (tool.editable ?? []).filter((key) => args[key] !== undefined).map((key) => `${key}=${args[key]}`);
    }
    const { approvedBy } = outcome;
    try {
      const touched = ctx.checkpoint ? touchedPaths(tool, args, ctx) : [];
      let checkpointFailed = false;
      if (touched.length) {
        try { await ctx.checkpoint!(touched); }
        catch {
          checkpointFailed = true;
          try { options.onWarning?.("Checkpoint capture failed; no undo is available for this change."); }
          catch { /* Diagnostics must not prevent the approved tool from running. */ }
        }
      }
      onStatus?.(args, "run");
      return { status: "success", output: await tool.run(args, ctx), approvedBy, editedFields, checkpointFailed };
    } catch (e) {
      return fail(redactSecrets(e instanceof Error ? e.message : String(e)), "error", approvedBy);
    }
  }
}
