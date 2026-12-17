import { afterEach, expect, it, vi } from "vitest";
import { synthesizeSpeech } from "./speech.js";

const env = { AIMAGIC_TOKEN: "fixture-speech-token", AIMAGIC_BASE_URL: "" };
afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("preserves the original cancellation during speech JSON body read (reject: %s)", async rejectBody => {
  const controller = new AbortController();
  const cancelled = new Error("Fixture request cancelled");
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const bodyBytes = new TextEncoder().encode(JSON.stringify({ audio: "AAAAAA==", mimeType: "audio/L16;rate=24000" }));
  const reader = {
    read: vi.fn(() => new Promise((resolve, reject) => {
      finish = () => rejectBody ? reject(new Error("Body decoder interrupted")) : resolve({ value: bodyBytes, done: false });
      started();
    })),
    cancel: vi.fn(async () => {}),
    releaseLock: vi.fn(),
  };
  const fetcher = vi.fn(async () => ({
    status: 200, ok: true, headers: new Headers(), body: { getReader: () => reader },
  } as unknown as Response));
  vi.stubGlobal("fetch", fetcher);
  const pending = synthesizeSpeech("Hello", env, controller.signal);
  const outcome = pending.then(() => undefined, error => error);
  await reading;
  controller.abort(cancelled);
  finish();
  expect(await outcome).toBe(cancelled);
  expect(reader.cancel).toHaveBeenCalled();
  expect(reader.read).toHaveBeenCalledOnce();
  expect(reader.releaseLock).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
});

it("still rejects invalid audio when the body genuinely is malformed", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ audio: "not audio", mimeType: "text/plain" })));
  await expect(synthesizeSpeech("Hello", env, new AbortController().signal)).rejects.toThrow(/playable speech audio/);
});