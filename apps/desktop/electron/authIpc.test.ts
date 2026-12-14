import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Electron loads the native module without TypeScript.
import { registerAuthIpc } from "./authIpc.mjs";

afterEach(() => vi.unstubAllGlobals());

const origin = "https://aimagicbackend.onrender.com";
function setup(env: Record<string, string> = {}) {
  const callbacks = new Map<string, (...a: any[]) => unknown>();
  const store = { env: () => env, set: vi.fn(async () => {}) };
  registerAuthIpc({ ipcMain: { handle: (name: string, fn: (...a: any[]) => unknown) => callbacks.set(name, fn) }, guard: () => {}, store, apply: async () => {} });
  return { call: (name: string, data?: unknown) => callbacks.get(name)!({}, data), store };
}
describe("Electron auth gateway policy", () => {
  it("does not send email or OTP to an unapproved origin", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { call } = setup();
    const input = { email: "fixture@example.test", baseUrl: "https://example.test" };
    expect(await call("auth_request_otp", input)).toMatchObject({ ok: false, error: expect.stringContaining("approved") });
    expect(await call("auth_verify_otp", { ...input, otp: "123456" })).toMatchObject({ ok: false, error: expect.stringContaining("approved") });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not dispatch a stored bearer when the saved origin is unapproved", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { call } = setup({ AIMAGIC_BASE_URL: "https://example.test", AIMAGIC_TOKEN: "fixture-token" });
    expect(await call("auth_status")).toMatchObject({ authenticated: false });
    expect(await call("auth_quota")).toMatchObject({ ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("requires the HTTP client to reject auth redirects", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 307, headers: { Location: "https://example.test" } }));
    vi.stubGlobal("fetch", fetch);
    const { call, store } = setup();
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456", baseUrl: origin })).toMatchObject({ ok: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(origin + "/auth/verify", expect.objectContaining({ redirect: "error" }));
    expect(store.set).not.toHaveBeenCalled();
  });
});
