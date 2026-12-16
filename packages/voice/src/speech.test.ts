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
  const json = vi.fn(() => new Promise((resolve, reject) => {
    finish = () => rejectBody ? reject(new Error("Body decoder interrupted")) : resolve({ audio: "AAAAAA==", mimeType: "audio/L16;rate=24000" });
    started();
  }));
  const fetcher = vi.fn(async () => ({ status: 200, ok: true, json } as unknown as Response));
  vi.stubGlobal("fetch", fetcher);
  const pending = synthesizeSpeech("Hello", env, controller.signal);
  const outcome = expect(pending).rejects.toBe(cancelled);
  await reading;
  controller.abort(cancelled);
  finish();
  await outcome;
  expect(fetcher).toHaveBeenCalledOnce();
});

it("still rejects invalid audio when the body genuinely is malformed", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ audio: "not audio", mimeType: "text/plain" })));
  await expect(synthesizeSpeech("Hello", env, new AbortController().signal)).rejects.toThrow(/playable speech audio/);
});