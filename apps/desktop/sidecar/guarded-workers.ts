import { GUARDED_WORKER_TOOLS, SpawnGate, type GuardedWorkerPolicy } from "@coatcard/tools-agent";
import { createGuardedWorkspaceReader } from "@coatcard/tools-fs";
import type { Workspace } from "./workspace.js";

// One cap across foreground Chat and background Tasks in this sidecar, not one per custom agent.
const gate = new SpawnGate(2, 2);

export function guardedWorkersEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.COATCARD_NATIVE_DESKTOP === "1" && env.COATCARD_DESKTOP_GUARDED_WORKERS === "1";
}

export function guardedWorkerStatus(env: NodeJS.ProcessEnv) {
  const enabled = guardedWorkersEnabled(env);
  return { enabled, tools: enabled ? [...GUARDED_WORKER_TOOLS] : [] };
}

/** The workspace generation belongs to the host, not the model or the worker's configured role. */
export function nativeGuardedWorker(workspace: Workspace, cwd: string): GuardedWorkerPolicy {
  const generation = workspace.generation;
  const ownsWorkspace = () => workspace.cwd === cwd && workspace.generation === generation;
  return {
    gate,
    async open(requested, signal) {
      if (requested !== cwd || signal.aborted || !ownsWorkspace()) throw new Error("Worker workspace is no longer current.");
      const read = await createGuardedWorkspaceReader(cwd);
      const isCurrent = () => ownsWorkspace() && !signal.aborted;
      if (!isCurrent()) throw new Error("Worker workspace is no longer current.");
      return {
        isCurrent,
        read: (path, requestedSignal) => read(path, { signal: requestedSignal, isCurrent }),
      };
    },
  };
}
