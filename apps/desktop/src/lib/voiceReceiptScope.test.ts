import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

function fixture(request: (method: string, params: unknown) => Promise<unknown>) {
  const source = readFileSync(new URL("../hooks/useChat.ts", import.meta.url), "utf8");
  const a = source.indexOf('    if (opts.voice && !builtin && !independent) {');
  const b = source.indexOf('    setBusy(true);', a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  const revision = { current: 0 };
  const notice = vi.fn();
  const setItems = vi.fn();
  const send = runInNewContext("(function(){" + source.slice(a, b) + "})", {
    opts: { voice: true }, builtin: false, independent: false, text: "synthetic", conversationRevision: revision,
    voiceDispatch: { current: null }, tp: { request }, notice, setItems,
  });
  return { send, revision, notice, setItems };
}

it("LIVE-12: local queueing is not delivery; preserve the draft and do not append a confirmed message", async () => {
  const request = vi.fn(async () => ({ ok: true }));
  const f = fixture(request);
  expect(await f.send()).toBe(false);
  expect(request).toHaveBeenCalledExactlyOnceWith("voice.text", { text: "synthetic" });
  expect(f.setItems).not.toHaveBeenCalled();
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining("delivery is not confirmed"), "info");
});

it.each([
  [{ ok: false, code: "too_large" }, "did not send"],
  [{ ok: false, code: "unavailable" }, "could not confirm delivery"],
  [null, "could not confirm delivery"],
])("LIVE-12: reports a bounded outcome without clearing the draft", async (receipt, copy) => {
  const request = vi.fn(async () => receipt);
  const f = fixture(request);
  expect(await f.send()).toBe(false);
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining(copy));
  expect(request).toHaveBeenCalledOnce();
});

it("LIVE-12: prevents concurrent duplicate dispatch and ignores late queue receipt after a conversation reset", async () => {
  let finish!: (receipt: unknown) => void;
  const request = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const f = fixture(request);
  const pending = f.send();
  expect(await f.send()).toBe(false);
  expect(request).toHaveBeenCalledOnce();
  f.revision.current++;
  finish({ ok: true });
  expect(await pending).toBe(false);
  expect(f.setItems).not.toHaveBeenCalled();
  expect(f.notice).not.toHaveBeenCalled();
});

it("LIVE-12: no reply is uncertain, not an invitation to retry automatically", async () => {
  const request = vi.fn(async () => { throw new Error("fixture connection drop"); });
  const f = fixture(request);
  expect(await f.send()).toBe(false);
  expect(request).toHaveBeenCalledOnce();
  expect(f.notice).toHaveBeenCalledWith(expect.stringContaining("Check for a reply before sending again"));
});
