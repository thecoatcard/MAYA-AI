export class StartupReadinessError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

function readinessFailure(error) {
  if (error instanceof StartupReadinessError && error.kind === "timeout")
    return "The desktop service took too long to respond.";
  if (error instanceof StartupReadinessError && error.kind === "rejected")
    return "The desktop service could not apply its configuration.";
  return "The desktop service could not confirm its configuration.";
}

// Supervise a process generation until its main-only configuration RPC is acknowledged.
export function superviseSidecar({ spawn, attach, initialize, retire, publish, reconnected, schedule = setTimeout, now = Date.now, healthyMs = 60_000 }) {
  let current, retries = 0, failureId = 0, stopped = false;
  let snapshot = { phase: "starting", failures: 0, message: null, recoveryId: 0 };
  const status = (phase, message = null) => {
    snapshot = { phase, failures: retries, message, recoveryId: phase === "ready" && retries ? failureId : 0 };
    publish(snapshot);
  };
  function start() {
    if (stopped || current) return;
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const entry = { child: null, ready: false, settled, settle };
    current = entry;
    function fail(message) {
      if (stopped || current !== entry) return;
      current = undefined;
      settle(false);
      if (entry.child) retire(entry.child);
      if (entry.readyAt !== undefined && now() - entry.readyAt >= healthyMs) retries = 0;
      const failed = ++retries;
      failureId++;
      status(failed <= 3 ? "retrying" : "failed", message);
      if (failed <= 3) schedule(() => { if (retries === failed) start(); }, 500);
    }
    try {
      const child = entry.child = spawn();
      child.on("error", () => fail("Could not launch the desktop service."));
      child.once("exit", () => fail("The desktop service stopped unexpectedly."));
      attach(child);
      Promise.resolve(initialize(child)).then((result) => {
        if (stopped || current !== entry) return;
        if (!Number.isSafeInteger(result?.applied) || result.applied < 0) {
          fail("The desktop service did not confirm its configuration.");
          return;
        }
        entry.ready = true;
        entry.readyAt = now();
        settle(true);
        status("ready");
        if (retries) reconnected();
      }, (error) => fail(readinessFailure(error)));
    } catch {
      fail("The desktop service could not start.");
    }
  }
  return { start, stop: () => { stopped = true; current?.settle(false); }, waitReady: () => current?.settled ?? Promise.resolve(false), get: () => snapshot };
}

// An accepted write that returned false is already in Node's buffer. Never replay it.
export function writeSidecarLine(process, line, maxBuffered) {
  const input = process?.stdin;
  if (!input?.writable) throw new Error("Desktop service disconnected.");
  if (input.writableNeedDrain || (input.writableLength ?? 0) + Buffer.byteLength(line) > maxBuffered)
    throw new Error("Desktop service is busy. Try again shortly.");
  input.write(line);
}

export function shouldRecoverLoad(code, isMainFrame) {
  return isMainFrame === true && code !== -3;
}

export function forwardCurrentLine(owner, current, emit, line) {
  if (owner === current()) emit(line);
}

export function rejectOwnedCalls(calls, owner) {
  for (const call of calls.values()) if (call.owner === owner) call.reject();
}

// Uses the native shell rather than IPC because the renderer itself may be gone.
export function createWindowRecovery({ usable, prompt, reload, close }) {
  let pending;
  const show = () => {
    if (pending || !usable()) return pending;
    pending = Promise.resolve().then(prompt).then(async ({ response }) => {
      if (!usable()) return;
      if (response !== 0) return close();
      try { await reload(); }
      catch { if (usable()) retryNeeded = true; }
    }).catch(() => { if (usable()) close(); }).finally(() => {
      pending = undefined;
      if (retryNeeded) { retryNeeded = false; return show(); }
    });
    return pending;
  };
  let retryNeeded = false;
  return show;
}
