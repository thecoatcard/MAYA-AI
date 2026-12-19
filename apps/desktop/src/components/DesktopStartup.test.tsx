import { expect, it } from "vitest";
import { startupView, type DesktopStartupStatus } from "./DesktopStartup.js";

it("shows an active problem but does not replay old recovery on a fresh renderer", () => {
  expect(startupView({ phase: "retrying", failures: 1, message: "The desktop service took too long to respond." }, false, 0))
    .toEqual({ message: "The desktop service took too long to respond.", recoveryId: 0 });
  expect(startupView({ phase: "ready", failures: 1, recoveryId: 1 }, false, 0)).toBeNull();
});

it("shows distinct neutral live recoveries once and ignores the stale failure message", () => {
  const ready: DesktopStartupStatus = { phase: "ready", failures: 1, recoveryId: 1, message: "old problem" };
  expect(startupView(ready, true, 0)).toEqual({ message: "The desktop service is ready again.", recoveryId: 1 });
  expect(startupView(ready, true, 1)).toBeNull();
  expect(startupView({ ...ready, recoveryId: 2 }, true, 1))
    .toEqual({ message: "The desktop service is ready again.", recoveryId: 2 });
});