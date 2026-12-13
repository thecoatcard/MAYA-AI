import { randomUUID } from "node:crypto";
import type { FilePilotEffects } from "@coatcard/tools-fs";
import type { LivePilotGuard, LivePilotTools } from "@coatcard/voice";
import { buildChatFilePilotRegistry, ChatFilePilot, type FilePilotDiff, type FilePilotReceipt } from "./chat-file-pilot.js";

export function voiceFilePilotEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.COATCARD_NATIVE_DESKTOP === "1" && env.COATCARD_DESKTOP_VOICE_FILE_PILOT === "1";
}

interface VoiceFilePilotHost {
  root: string;
  userData: string;
  effects?: FilePilotEffects;
  current(): boolean;
  canEdit(): boolean;
  modeRevision(): number;
  ask(diff: FilePilotDiff, expiresAt: number, signal: AbortSignal): Promise<boolean>;
  receipt(receipt: FilePilotReceipt): void;
}

/** The model only receives two descriptors. Direct registry invocation must not bypass the pilot. */
export function createVoiceFilePilot(host: VoiceFilePilotHost): LivePilotTools {
  const tools = buildChatFilePilotRegistry();
  const generations = new WeakMap<LivePilotGuard, ChatFilePilot>();
  return {
    tools,
    async execute(call, guard) {
      const fail = (output: string) => ({ id: call.id, name: call.name, output, isError: true });
      if (!tools.get(call.name)) return fail("Tool unavailable in the workspace pilot.");
      const current = () => host.current() && guard.isCurrent();
      if (!current()) return fail("This Voice run is no longer current.");
      let pilot = generations.get(guard);
      if (!pilot) {
        const runId = randomUUID(); // Host-owned, never passed to Gemini or UI.
        const scoped = new ChatFilePilot({
          surface: "Voice", root: host.root, userData: host.userData, effects: host.effects,
          runId: () => current() ? runId : undefined,
          isCurrentWorkspace: (root) => root === host.root && current(),
          canEdit: () => host.canEdit(), modeRevision: () => host.modeRevision(),
          ask: (diff, expiresAt) => host.ask(diff, expiresAt, guard.signal),
          receipt: (receipt) => host.receipt(receipt),
        });
        guard.signal.addEventListener("abort", () => scoped.cancelRun(runId), { once: true });
        generations.set(guard, scoped);
        pilot = scoped;
      }
      const outcome = await pilot.execute(call, { cwd: host.root, signal: guard.signal }, () => {});
      if (outcome?.status === "success") return { id: call.id, name: call.name, output: outcome.output };
      return fail(outcome && "message" in outcome ? outcome.message : "Tool unavailable in the workspace pilot.");
    },
  };
}
