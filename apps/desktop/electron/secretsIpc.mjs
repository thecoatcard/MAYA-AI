// IPC surface of the secret store. Every channel is sender-validated (`guard` throws "forbidden" unless the call comes
// from the app's own main frame), every payload is validated with strict zod schemas, and no reply ever carries a secret:
//   secrets_status()                 -> {available, reason?, corrupt?, services:{gemini,mail,github,notion}}   (masked values only)
//   secrets_set({service, fields})   -> {ok:true, status} | {ok:false, error}
//   secrets_clear({service})         -> {ok:true, status} | {ok:false, error}
import { clearSchema, setSchema } from "./secretStore.mjs";

/**
 * @param {{ ipcMain: { handle(ch: string, fn: (e: any, ...a: any[]) => any): void }, guard: (e: any) => void, store: ReturnType<typeof import("./secretStore.mjs").createSecretStore>, apply: () => Promise<void> }} o
 */
export function registerSecretsIpc({ ipcMain, guard, store, apply }) {
  const fail = (e) => ({ ok: false, error: e?.name === "SecretError" && typeof e.message === "string" ? e.message : "Could not save the key." }); // SecretError messages are fixed text; anything else is generic
  ipcMain.handle("secrets_status", (e) => { guard(e); return store.status(); });
  ipcMain.handle("secrets_set", async (e, req) => {
    guard(e);
    const p = setSchema.safeParse(req);
    if (!p.success) return { ok: false, error: "Invalid request." };
    try {
      const status = await store.set(p.data.service, p.data.fields);
      let applied = true;
      try { await apply(); } catch { applied = false; } // the sidecar picks the values up at its next start
      return { ok: true, status, ...(applied ? {} : { applied: false }) };
    } catch (err) { return fail(err); }
  });
  ipcMain.handle("secrets_clear", async (e, req) => {
    guard(e);
    const p = clearSchema.safeParse(req);
    if (!p.success) return { ok: false, error: "Invalid request." };
    try {
      const status = await store.clear(p.data.service);
      let applied = true;
      try { await apply(); } catch { applied = false; }
      return { ok: true, status, ...(applied ? {} : { applied: false }) };
    } catch (err) { return fail(err); }
  });
}
