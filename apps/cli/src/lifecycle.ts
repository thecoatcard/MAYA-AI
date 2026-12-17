/** Report one warning while writes are failing; don't include transcripts or local paths. */
export function createSessionSaver(save: () => Promise<void>, warning: (message: string) => void) {
  let reported = false;
  return async () => {
    try { await save(); reported = false; }
    catch {
      if (!reported) warning("Could not save this session. Your current conversation is still in memory; free space or check write access before exiting.");
      reported = true;
    }
  };
}

export function restoreSessionState<M, T>(agent: { history: M[]; todos: T[] }, session: { history: M[]; todos?: T[] }) {
  agent.history.splice(0, agent.history.length, ...session.history);
  agent.todos = [...(session.todos ?? [])];
}

export function modePersistenceLabel(mode: string, saved: boolean) {
  if (mode === "allow-all") return "this session only";
  return saved ? "saved for this folder" : "this session only; could not save for this folder";
}

/** Keep preprocessing and dispatch inside the same recoverable loop boundary. */
export async function runCliCommand(work: () => Promise<void>, onError: (error: unknown) => void, reset: () => void) {
  try { await work(); }
  catch (error) { onError(error); }
  finally { reset(); }
}
