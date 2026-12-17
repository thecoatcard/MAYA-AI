import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error This is the real Electron main-process IPC module.
import { registerAuthIpc } from "../electron/authIpc.mjs";

const origin = "https://aimagicbackend.onrender.com";
const fixtureContract = { otp: { coatcardScoped: true }, desktop: { contractVersion: 1, nativeLiveEnrollment: true } };
function fixture() {
  const handlers = new Map<string, (event: object) => Promise<unknown>>();
  const sender = {};
  const guard = vi.fn((event: object) => { if (event !== sender) throw new Error("Unexpected sender"); });
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const apply = vi.fn();
  registerAuthIpc({ ipcMain: { handle: (name: string, handler: (event: object) => Promise<unknown>) => handlers.set(name, handler) },
    guard, store: { env: () => ({ AIMAGIC_TOKEN:"fixture-not-for-public-read", AIMAGIC_EMAIL:"fixture@example.test", AIMAGIC_BASE_URL:origin }) },
    apply, packaged: true });
  const run = (event = sender) => handlers.get("auth_check_backend_compatibility")!(event);
  return {run, fetcher, guard, apply};
}
afterEach(() => { vi.unstubAllGlobals(); });

it("checks the current saved fixture contract through a credential-free bounded GET only", async () => {
  const f = fixture();
  expect(f.fetcher).not.toHaveBeenCalled();
  f.fetcher.mockResolvedValueOnce(Response.json(fixtureContract));
  await expect(f.run()).resolves.toEqual({state:"recognized", version:1, nativeLiveEnrollment:true});
  expect(f.fetcher).toHaveBeenCalledOnce();
  const [url, init] = f.fetcher.mock.calls[0]!;
  expect(String(url)).toBe(origin + "/auth/capabilities");
  expect(init?.method).toBe("GET");
  expect(init?.body).toBeUndefined();
  expect(new Headers(init?.headers).has("authorization")).toBe(false);
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(f.apply).not.toHaveBeenCalled();
});

it.each([
  [404, {error:"Not Found", statusCode:404}, {state:"not-reported"}],
  [200, {otp:{coatcardScoped:true}}, {state:"not-reported"}],
  [200, {desktop:{contractVersion:"1", nativeLiveEnrollment:true}}, {state:"not-reported"}],
  [200, {desktop:{contractVersion:1, nativeLiveEnrollment:"yes"}}, {state:"not-reported"}],
  [200, {desktop:{contractVersion:2}}, {state:"incompatible", version:2}],
  [200, {desktop:{contractVersion:1, nativeLiveEnrollment:false}}, {state:"recognized", version:1, nativeLiveEnrollment:false}],
])("distinguishes absent, malformed and explicitly incompatible fixture contracts (%s)", async (status, body, expected) => {
  const f = fixture();
  f.fetcher.mockResolvedValueOnce(Response.json(body, {status}));
  await expect(f.run()).resolves.toEqual(expected);
});

it("leaves transport failure unreported and a blocked local sender makes no request", async () => {
  const f = fixture();
  await expect(f.run({})).rejects.toThrow("Unexpected sender");
  expect(f.fetcher).not.toHaveBeenCalled();
  f.fetcher.mockRejectedValueOnce(new DOMException("Fixture timeout", "TimeoutError"));
  await expect(f.run()).resolves.toEqual({state:"not-reported"});
});
