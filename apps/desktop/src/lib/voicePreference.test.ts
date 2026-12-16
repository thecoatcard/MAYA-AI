import { afterEach, describe, expect, it, vi } from "vitest";
import { getDeviceVoiceTransport, setDeviceVoiceTransport } from "./voicePreference.js";

afterEach(() => vi.unstubAllGlobals());
describe("voice device preference", () => {
  it("stores only the transport enum, never an account, token, or invalid choice", () => {
    const setItem = vi.fn();
    vi.stubGlobal("window", { localStorage: { setItem, getItem: () => "native" } });
    expect(getDeviceVoiceTransport()).toBe("native");
    expect(() => setDeviceVoiceTransport("opaque-credential" as never)).toThrow();
    expect(setItem).not.toHaveBeenCalled();
    setDeviceVoiceTransport("direct");
    expect(setItem.mock.calls).toEqual([["coatcard.voice.transport", "direct"]]);
  });
});
