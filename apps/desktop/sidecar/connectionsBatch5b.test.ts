import { expect, it, vi } from "vitest";
import { testConnection } from "./connections.js";

it("categorizes local setup, absent test, failed probe and timeout without using provider text", async () => {
  const probe = vi.fn().mockRejectedValue(new Error("synthetic provider diagnostic"));
  const env = { AIMAGIC_TOKEN: "fake-not-usable" };
  await expect(testConnection("aimagic", { aimagic: probe }, {})).resolves.toMatchObject({ok:false, code:"NOT_CONFIGURED"});
  expect(probe).not.toHaveBeenCalled();
  await expect(testConnection("aimagic", {}, env)).resolves.toMatchObject({ok:false, code:"UNAVAILABLE"});
  await expect(testConnection("aimagic", { aimagic: probe }, env)).resolves.toMatchObject({ok:false, code:"FAILED"});
  await expect(testConnection("aimagic", { aimagic: () => new Promise(() => {}) }, env, 5)).resolves.toMatchObject({ok:false, code:"TIMEOUT"});
});
