import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAuthIpc } from "./authIpc.mjs";
import { SecretsApplier } from "../sidecar/secrets.js";

const email = "test@example.test";
const token = "synthetic-user-token";
function boot(initial = token) {
  const env = { AIMAGIC_TOKEN: initial, AIMAGIC_EMAIL: email, AIMAGIC_BASE_URL: "http://127.0.0.1:3001" };
  const set = vi.fn(async (_service: string, fields: any) => { env.AIMAGIC_TOKEN = fields.token; });
  const apply = vi.fn(async (_signedOut: boolean) => {});
  const notifySession = vi.fn();
  const handlers: Record<string, (...args: any[]) => Promise<any>> = {};
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  registerAuthIpc({
    ipcMain: { handle(key: string, handler: any) { handlers[key] = handler; } },
    guard() {}, store: { env: () => env, set }, apply, notifySession,
  });
  return { handlers, fetch, set, apply, notifySession, env };
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("desktop session lifecycle", () => {
  it("coalesces simultaneous status calls and never sends a bearer to the renderer", async () => {
    const { handlers, fetch } = boot();
    fetch.mockResolvedValueOnce(Response.json({ email })).mockResolvedValueOnce(Response.json({ used_today: 1 }));
    const states = await Promise.all([handlers.auth_status({}), handlers.auth_status({})]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(states[0]).toMatchObject({ authenticated: true, quota: { used_today: 1 } });
    expect(JSON.stringify(states)).not.toContain(token);
  });

  it("rolls back the saved login if the worker cannot confirm it", async () => {
    const { handlers, fetch, env, apply, notifySession } = boot();
    apply.mockRejectedValueOnce(new Error("sidecar unavailable"));
    fetch.mockResolvedValueOnce(Response.json({ token: "new-credential" }));
    expect((await handlers.auth_verify_otp({}, { email, otp: "123456" })).ok).toBe(false);
    expect(env.AIMAGIC_TOKEN).toBe(token);
    expect(notifySession).not.toHaveBeenCalled();
  });

  it("does not accept an OTP response after sign-out", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "");
    const { handlers, fetch, set } = boot("");
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const signIn = handlers.auth_verify_otp({}, { email, otp: "123456" });
    expect((await handlers.auth_logout({})).ok).toBe(true);
    finish(Response.json({ token }));
    expect((await signIn).ok).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("reports failed local clearing, even when server logout succeeded", async () => {
    const { handlers, fetch, set, notifySession } = boot();
    fetch.mockResolvedValueOnce(Response.json({ message: "ok" }));
    set.mockRejectedValueOnce(new Error("locked"));
    expect(await handlers.auth_logout({})).toMatchObject({ ok: false, error: expect.stringContaining("secure storage") });
    expect(notifySession).not.toHaveBeenCalled();
  });

  it("masks a launch-time login for the rest of this session even when logout is offline", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", token);
    const { handlers, fetch, apply } = boot("");
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await handlers.auth_logout({})).toMatchObject({ ok: true, warning: expect.any(String) });
    expect(apply).toHaveBeenCalledWith(true);
    expect((await handlers.auth_status({})).authenticated).toBe(false);
    const env = { AIMAGIC_TOKEN: token, AIMAGIC_EMAIL: email };
    new SecretsApplier(env).apply({ env: { AIMAGIC_TOKEN: "", AIMAGIC_EMAIL: "" } });
    expect(env.AIMAGIC_TOKEN).toBe("");
    expect(env.AIMAGIC_EMAIL).toBe("");
  });
});
