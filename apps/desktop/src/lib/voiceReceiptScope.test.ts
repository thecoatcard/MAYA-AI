import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it("does not append the prior chat's accepted Live text or a failed send notice after reset", async () => {
  const source = readFileSync(new URL("../hooks/useChat.ts", import.meta.url), "utf8");
  const a = source.indexOf('    if (opts.voice && !builtin) {');
  const b = source.indexOf('    setBusy(true);', a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  const send = runInNewContext("(function(){" + source.slice(a, b) + "})", {
    opts: { voice: true }, builtin: false, text: "synthetic", conversationRevision: { current: 0 },
    tp: { request: () => Promise.resolve({ ok: true }) }, setItems: vi.fn(), notice: vi.fn(),
  });
  expect(await send()).toBe(true);
  const revision = { current: 0 };
  const setItems = vi.fn();
  const notice = vi.fn();
  let finish!: (receipt: unknown) => void;
  const deferred = new Promise(resolve => { finish = resolve; });
  const delayed = runInNewContext("(function(){" + source.slice(a, b) + "})", {
    opts: { voice: true }, builtin: false, text: "synthetic", conversationRevision: revision,
    tp: { request: () => deferred }, setItems, notice,
  });
  const receipt = delayed();
  revision.current++;
  finish({ ok: true });
  expect(await receipt).toBe(false);
  expect(setItems).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
});
