import { describe, expect, it } from "vitest";
import { LIVE_UNAVAILABLE, liveStartNotice, unavailableDesktopLive } from "../../shared/liveAvailability.js";
describe("Live Voice release gate", () => {
  it("fails closed before creating a Voice session and tells users Text Chat still works", async () => {
    await expect(unavailableDesktopLive()).rejects.toThrow(LIVE_UNAVAILABLE);
    expect(liveStartNotice(new Error(LIVE_UNAVAILABLE), false)).toMatch(/Text Chat is still available/);
  });
  it("does not expose raw connection details or mislabel microphone errors", () => {
    expect(liveStartNotice(new Error("private network detail"), false)).not.toContain("private network detail");
    expect(liveStartNotice(null, true)).toMatch(/audio processing/);
    expect(liveStartNotice({ name: "NotAllowedError" }, true)).toMatch(/permission was denied/);
    expect(liveStartNotice({ name: "NotFoundError" }, true)).toMatch(/No supported microphone/);
    expect(liveStartNotice({ name: "NotReadableError" }, true)).toMatch(/Close other apps/);
    expect(liveStartNotice({ name: "TimeoutError" }, true)).toMatch(/too long/);
  });
});
