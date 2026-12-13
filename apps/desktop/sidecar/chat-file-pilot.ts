import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { redactSecrets, ToolRegistry, type AgentOptions, type ToolExecution } from "@coatcard/core";
import { createWorkspaceFilePilot, type FilePilotEffects, redactSecrets as redactEnvironmentSecrets } from "@coatcard/tools-fs";

export interface FilePilotDiff { path: string; offset: number; removed: string; added: string }
export interface FilePilotReceipt { id: string; path: string }
type Execute = NonNullable<AgentOptions["executeTool"]>;
const readSchema = z.object({ path: z.string(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional(), line_numbers: z.boolean().optional() });
const editSchema = z.object({ path: z.string(), old_string: z.string().min(1), new_string: z.string() });

/** Schema-only registry: only the trusted host executor can run these two tools. */
export function buildChatFilePilotRegistry(): ToolRegistry {
  const run = async () => { throw new Error("Pilot tools require the trusted Chat executor."); };
  return new ToolRegistry([
    { name: "read_file", description: "Read a small workspace UTF-8 text file.", schema: readSchema, risk: "read", run },
    { name: "edit_file", description: "Propose a small, single-occurrence workspace text edit for explicit approval.", schema: editSchema, risk: "write", run },
  ]);
}

export function chatFilePilotEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.COATCARD_NATIVE_DESKTOP === "1" && env.COATCARD_DESKTOP_FILE_PILOT === "1";
}

interface Host {
  surface?: "Chat" | "Voice";
  root: string;
  userData: string;
  effects?: FilePilotEffects;
  runId(): string | undefined;
  isCurrentWorkspace(root: string): boolean;
  canEdit(): boolean;
  modeRevision(): number;
  ask(diff: FilePilotDiff, expiresAt: number): Promise<boolean>;
  receipt(receipt: FilePilotReceipt): void;
}

/** No tool registration: this is injected only in the root desktop Chat Agent. */
export class ChatFilePilot {
  private readonly pilot: ReturnType<typeof createWorkspaceFilePilot>;
  constructor(private readonly host: Host) {
    const workspaceId = createHash("sha256").update(host.root).digest("hex");
    this.pilot = createWorkspaceFilePilot({
      enabled: true, workspaceId, workspaceRoot: host.root,
      checkpointDir: join(host.userData, "file-pilot-checkpoints", workspaceId),
      effects: host.effects,
    });
  }

  readonly execute: Execute = async (call, ctx, onRun): Promise<ToolExecution> => {
    if (call.name !== "read_file" && call.name !== "edit_file") return { status: "error", message: "Tool unavailable in the workspace pilot." };
    const active = this.host.runId();
    const surface = this.host.surface ?? "Chat";
    if (!active || ctx.cwd !== this.host.root) return { status: "error", message: "No active " + surface + " run in this workspace." };
    const mode = this.host.modeRevision();
    const current = () => this.host.isCurrentWorkspace(this.host.root) && this.host.runId() === active;
    const guard = { signal: ctx.signal, isCurrent: () => current() && (call.name !== "edit_file" || (this.host.canEdit() && this.host.modeRevision() === mode)) };
    try {
      if (call.name === "read_file") {
        const { path, offset, limit, line_numbers } = readSchema.parse(call.args);
        onRun();
        const source = await this.pilot.read(path, guard);
        if (!offset && !limit && !line_numbers) return { status: "success", output: redactSecrets(source) };
        const lines = source.split(/\r?\n/);
        const start = (offset ?? 1) - 1;
        const slice = lines.slice(start, limit === undefined ? undefined : start + limit);
        return { status: "success", output: redactSecrets(line_numbers ? slice.map((s, i) => `${start + i + 1}\t${s}`).join("\n") : slice.join("\n")) };
      }
      if (!this.host.canEdit()) return { status: "error", message: "Plan mode does not allow edits." };
      const { path, old_string, new_string } = editSchema.parse(call.args);
      const scope = { runId: active, callId: call.id };
      const draft = await this.pilot.prepareEdit(scope, { path, oldText: old_string, newText: new_string }, guard);
      const diff = { path: draft.path, ...draft.diff };
      // Fail closed if the renderer couldn't faithfully display the entire approved diff.
      const displayed = [diff.path, diff.removed, diff.added];
      if (displayed.some((s) => redactEnvironmentSecrets(s) !== s || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s))
          || Buffer.byteLength(displayed.join(""), "utf8") > 16 * 1024) {
        return { status: "error", message: "This edit cannot be shown as a complete, safe approval preview." };
      }
      if (!await this.host.ask(diff, draft.expiresAt)) return { status: "denied", message: "User denied this action." };
      ctx.signal?.throwIfAborted();
      if (!guard.isCurrent()) return { status: "error", message: "This " + surface + " run or its permission mode changed. Request a fresh edit." };
      const proof = { id: draft.id, digest: draft.digest };
      await this.pilot.approve(scope, proof);
      onRun();
      const receipt = await this.pilot.commit(scope, proof, guard);
      this.host.receipt({ id: receipt.id, path: draft.path });
      return { status: "success", approvedBy: "user", output: `Edited ${draft.path}. Targeted Undo is available for this edit.` };
    } catch (e) {
      return { status: "error", message: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 600) };
    }
  };

  cancelRun(id: string): void { this.pilot.cancelRun(id); }
  undo(id: string) {
    const mode = this.host.modeRevision();
    return this.pilot.undo(id, { isCurrent: () => this.host.isCurrentWorkspace(this.host.root) && this.host.canEdit() && this.host.modeRevision() === mode });
  }
}
