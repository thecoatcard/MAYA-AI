import { applyPatch, type ApprovedBy, type FeedbackScope, type Permissions } from "./permissions.js";
import { redactSecrets } from "./redact.js";
import type { ToolRegistry } from "./registry.js";
import type { ToolContext } from "./types.js";

export const TOOL_DENIED_MESSAGE = "User denied this action.";

export type ToolExecution =
  | { status: "success"; output: string; approvedBy?: ApprovedBy; editedFields?: string[] }
  | { status: "denied" | "error"; message: string; approvedBy?: ApprovedBy }
  | { status: "revised"; scope: FeedbackScope; feedback: string };

interface ToolExecutionOptions {
  request?: string;
  tools: ToolRegistry;
  permissions: Permissions;
  /** Surface-level availability checks run after schema validation. */
  blocked?: (name: string) => string | undefined;
  onStatus?: (args: unknown, status: "run" | "denied" | "error") => void;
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
    const denied = ctx.validateTool?.(tool.name, call.args);
    if (denied) return fail(denied, "error");
    const parsed = tool.schema.safeParse(call.args);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.message}`, "error");
    const blocked = options.blocked?.(tool.name);
    if (blocked) return fail(blocked, "error");
    const problem = options.request && tool.checkRequest?.(parsed.data, options.request);
    if (problem) return fail(problem, "error");
    const key = tool.executionKey?.(parsed.data);
    if (key && ctx.dispatched?.has(key)) return fail("This action was already attempted in this turn. Use the previous result. Do not retry.", "error");

    // Keep previews and permission prompts serialized, not tool execution.
    const started = Date.now();
    const gate = this.permissionTail.then(async () => {
      ctx.signal?.throwIfAborted();
      let preview;
      if (tool.preview && (permissions.needsApproval?.(tool, parsed.data, ctx) ?? true)) {
        try { preview = await tool.preview(parsed.data, ctx); } catch { preview = undefined; }
      }
      return permissions.decide(tool, parsed.data, preview, ctx);
    });
    this.permissionTail = gate.catch(() => {});
    const outcome = await gate;
    ctx.measure?.("authorizationMs", Date.now() - started);
    ctx.signal?.throwIfAborted();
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
      const deniedEdit = ctx.validateTool?.(tool.name, args) ?? (options.request ? tool.checkRequest?.(args, options.request) : undefined);
      if (deniedEdit) return fail(deniedEdit, "error");
      editedFields = (tool.editable ?? []).filter((key) => args[key] !== undefined).map((key) => `${key}=${args[key]}`);
    }
    const { approvedBy } = outcome;
    try {
      const identity = tool.executionKey?.(args);
      if (identity && ctx.dispatched) {
        if (ctx.dispatched.has(identity)) return fail("Duplicate action blocked. Use the previous result.", "error");
        ctx.dispatched.add(identity);
      }
      onStatus?.(args, "run");
      const running = Date.now();
      try {
        const output = await tool.run(args, ctx);
        return { status: "success", output, approvedBy, editedFields };
      } finally {
        ctx.measure?.("toolMs", Date.now() - running);
      }
    } catch (e) {
      return fail(redactSecrets(e instanceof Error ? e.message : String(e)), "error", approvedBy);
    }
  }
}
