import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const text = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const handler = text.slice(text.indexOf('ipcMain.handle("rpc_send"'), text.indexOf("// ---- window controls"));

function fixture() {
  let complete!: (ok: boolean) => void;
  const wait = new Promise<boolean>((resolve) => { complete = resolve; });
  const write = vi.fn();
  let send!: (e: unknown, line: string) => Promise<void>;
  const context = {
    ipcMain: { handle(_channel: string, fn: typeof send) { send = fn; } },
    trustedSender: () => true, MAX_LINE: 1000, child: { stdin: { writable: true, write } },
    startup: { waitReady: () => wait }, quitting: false,
    authSidecarRevision: 0, authSidecarSyncPending: false,
  };
  runInNewContext(handler, context);
  const submit = () => send({}, JSON.stringify({ id: 1, method: "sessions.list" }));
  return { context, write, submit, complete };
}

it("blocks an RPC whose auth generation changed while waiting for the sidecar", async () => {
  const f = fixture();
  const pending = f.submit();
  f.context.authSidecarRevision++;
  f.complete(true);
  await expect(pending).rejects.toThrow("connection changed");
  expect(f.write).not.toHaveBeenCalled();
});

it("blocks pending sync and obsolete workers but sends normally after both checks pass", async () => {
  const pending = fixture();
  pending.context.authSidecarSyncPending = true;
  await expect(pending.submit()).rejects.toThrow("sync is pending");
  expect(pending.write).not.toHaveBeenCalled();
  const stale = fixture();
  const request = stale.submit();
  stale.context.child = { stdin: { writable: true, write: vi.fn() } };
  stale.complete(true);
  await expect(request).rejects.toThrow("not ready");
  expect(stale.write).not.toHaveBeenCalled();
  const valid = fixture();
  const accepted = valid.submit();
  valid.complete(true);
  await accepted;
  expect(valid.write).toHaveBeenCalledOnce();
});
