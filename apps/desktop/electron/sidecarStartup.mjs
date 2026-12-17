// Supervise a process generation until its main-only configuration RPC is acknowledged.
export function superviseSidecar({ spawn, attach, initialize, retire, publish, reconnected, schedule = setTimeout }) {
  let current, retries = 0, stopped = false;
  let snapshot = { phase: "starting", failures: 0, lastFailure: null };
  const status = (phase, message = null) => {
    snapshot = { phase, failures: retries, message, lastFailure: message ?? snapshot.lastFailure };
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
      const failed = ++retries;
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
        settle(true);
        status("ready");
        if (retries) reconnected();
      }, () => fail("The desktop service could not load its configuration."));
    } catch {
      fail("The desktop service could not start.");
    }
  }
  return { start, stop: () => { stopped = true; current?.settle(false); }, waitReady: () => current?.settled ?? Promise.resolve(false), get: () => snapshot };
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
