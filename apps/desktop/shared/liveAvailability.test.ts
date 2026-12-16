import { describe, expect, it, vi } from "vitest";
import { readVoiceTransport, voiceTransportFromPreference, withVoiceTransport } from "./liveAvailability.js";

describe("voice transport consent boundary", () => {
  it("preserves the direct default for old preferences but never interprets malformed or unreadable storage as permission to start it", () => {
    expect(voiceTransportFromPreference(null)).toBe("direct");
    expect(voiceTransportFromPreference("direct")).toBe("direct");
    expect(voiceTransportFromPreference("native")).toBe("native");
    expect(() => voiceTransportFromPreference("??")).toThrow("could not be read");
    expect(() => readVoiceTransport({ getItem() { throw new Error("storage unavailable"); } })).toThrow("could not be read");
  });
  it.each(["declined", "revoked", "provider failed"])("does not switch to direct when the opted-in Native request is %s", async (reason) => {
    const direct = vi.fn(async () => "direct audio");
    const native = vi.fn(async () => { throw new Error(reason); });
    await expect(withVoiceTransport("native", { direct, native })).rejects.toThrow(reason);
    expect(native).toHaveBeenCalledTimes(1);
    expect(direct).not.toHaveBeenCalled();
  });
  it("does not run a native authorization or mutate enrollment when a legacy direct session starts", async () => {
    const direct = vi.fn(async () => "direct audio");
    const native = vi.fn(async () => "native audio");
    await expect(withVoiceTransport("direct", { direct, native })).resolves.toBe("direct audio");
    expect(direct).toHaveBeenCalledTimes(1);
    expect(native).not.toHaveBeenCalled();
  });
});