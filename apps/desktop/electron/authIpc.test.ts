import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Electron loads the native module without TypeScript.
import { registerAuthIpc } from "./authIpc.mjs";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const origin = "https://aimagicbackend.onrender.com";
function setup(env: Record<string, string> = {}, packaged = false) {
  const callbacks = new Map<string, (...a: any[]) => unknown>();
  vi.stubEnv("AIMAGIC_EMAIL", "");
  const store = { env: () => env, set: vi.fn(async (_provider: string, updated: { token?: string | null; email?: string | null }) => {
    if ("token" in updated) env.AIMAGIC_TOKEN = updated.token ?? "";
    if ("email" in updated) env.AIMAGIC_EMAIL = updated.email ?? "";
  }) };
  const apply = vi.fn(async () => {});
  const notifySession = vi.fn();
  registerAuthIpc({ ipcMain: { handle: (name: string, fn: (...a: any[]) => unknown) => callbacks.set(name, fn) }, guard: () => {}, store, apply, notifySession, packaged });
  return { call: (name: string, data?: unknown) => callbacks.get(name)!({}, data), store, apply, notifySession };
}
describe("Electron auth gateway policy", () => {
  it("onboards with only an OTP and the secure vault, ignoring inherited session and origin", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "inherited-fixture-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.invalid");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ message: "Code sent" }))
      .mockResolvedValueOnce(Response.json({ token: "vault-verified-session" }))
      .mockResolvedValueOnce(Response.json({ email: "fixture@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, store } = setup({ AIMAGIC_BASE_URL: "https://saved-nondefault.invalid" }, true);
    expect(await call("auth_status")).toMatchObject({ authenticated: false, baseUrl: origin });
    expect(fetch).not.toHaveBeenCalled();
    expect(await call("auth_request_otp", { email: "fixture@example.test" })).toMatchObject({ ok: true });
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" })).toMatchObject({ ok: true, session: { authenticated: true, email: "fixture@example.test" } });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/auth/login", "/auth/verify", "/v1/users/me", "/v1/quota"].map(route => origin + route));
    expect(fetch.mock.calls.map(([, options]) => new Headers(options.headers).get("authorization"))).toEqual([null, null, "Bearer vault-verified-session", "Bearer vault-verified-session"]);
    expect(store.set).toHaveBeenCalledWith("aimagic", { token: "vault-verified-session", email: "fixture@example.test", baseUrl: origin });
  });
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

describe("legacy AiMagic session contracts", () => {
  it.each(["success", "offline"])("never returns old account state after a newer login (%s)", async kind => {
    let resolveProfile!: (value: Response) => void;
    let rejectProfile!: (error: Error) => void;
    const oldProfile = new Promise<Response>((resolve, reject) => { resolveProfile = resolve; rejectProfile = reject; });
    const fetch = vi.fn().mockResolvedValueOnce(oldProfile)
      .mockResolvedValueOnce(Response.json({ plan: "premium" }))
      .mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, notifySession } = setup({ AIMAGIC_TOKEN: "old-fixture-token", AIMAGIC_EMAIL: "old@example.test" });
    const old = call("auth_status");
    expect(await call("auth_verify_otp", { email: "new@example.test", otp: "123456" })).toMatchObject({ ok: true });
    if (kind === "success") resolveProfile(Response.json({ email: "old@example.test" }));
    else rejectProfile(new Error("old profile failed"));
    expect(await old).toMatchObject({ authenticated: true, email: "new@example.test", plan: "free" });
    expect(notifySession).toHaveBeenCalledOnce();
  });

  it("discards successful quota data from the previous token after sign-out", async () => {
    let resolveQuota!: (value: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { resolveQuota = resolve; }))
      .mockResolvedValueOnce(Response.json({ message: "Logged out" }));
    vi.stubGlobal("fetch", fetch);
    const { call } = setup({ AIMAGIC_TOKEN: "old-fixture-token" });
    const old = call("auth_quota");
    expect(await call("auth_logout")).toMatchObject({ ok: true });
    resolveQuota(Response.json({ plan: "premium", remaining: 900 }));
    expect(await old).toMatchObject({ ok: false, code: "STALE_SESSION" });
  });
  it.each([403, 429, 503])("does not authenticate a saved credential on profile HTTP %s", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({}, { status }))
      .mockResolvedValueOnce(Response.json({ plan: "free" })));
    const { call, store } = setup({ AIMAGIC_TOKEN: "saved-fixture", AIMAGIC_EMAIL: "fixture@example.test" });
    expect(await call("auth_status")).toMatchObject({ authenticated: false, plan: null, quota: null, offline: true });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("keeps a verified profile authenticated when quota is unavailable without guessing a Free plan", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ email: "verified@example.test" }))
      .mockRejectedValueOnce(new Error("quota unavailable")));
    const { call, store } = setup({ AIMAGIC_TOKEN: "saved-fixture" });
    expect(await call("auth_status")).toMatchObject({ authenticated: true, email: "verified@example.test", plan: null, quota: null });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("reports OTP session verification unavailable without erasing the issued saved bearer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json({}, { status: 503 })));
    const { call, store, notifySession } = setup();
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: false, code: "SESSION_UNAVAILABLE", session: { authenticated: false, offline: true } });
    expect(store.set).toHaveBeenCalledOnce();
    expect(notifySession).not.toHaveBeenCalled();
  });
  it("uses the profile and quota routes and expires a rejected active session", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ email: "fixture@example.test" }))
      .mockResolvedValueOnce(Response.json({ code: "UNAUTHORIZED" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const { call, store, apply, notifySession } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    expect(await call("auth_status")).toMatchObject({ authenticated: false, expired: true });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([origin + "/v1/users/me", origin + "/v1/quota"]);
    expect(store.set).toHaveBeenCalledWith("aimagic", { token: null });
    expect(apply).toHaveBeenCalledOnce();
    expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ expired: true, authenticated: false }));
  });

  it("does not report OTP success when the new session is rejected even if quota is offline", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ code: "UNAUTHORIZED" }, { status: 401 }))
      .mockRejectedValueOnce(new Error("fixture quota offline"));
    vi.stubGlobal("fetch", fetch);
    const { call, notifySession } = setup();
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: false, code: "UNAUTHORIZED" });
    expect(notifySession).toHaveBeenCalledOnce();
    expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, expired: true }));
  });

  it("preserves fresh sign-in when old quota returns 401", async () => {
    let finishOld!: (response: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, store, notifySession } = setup({ AIMAGIC_TOKEN: "old-fixture-token" });
    const old = call("auth_quota");
    expect(await call("auth_verify_otp", { email: "new@example.test", otp: "123456" })).toMatchObject({ ok: true });
    finishOld(Response.json({ code: "UNAUTHORIZED" }, { status: 401 }));
    expect(await old).toMatchObject({ code: "STALE_SESSION" });
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(notifySession).toHaveBeenCalledTimes(1);
  });

  it("surfaces an invalid OTP without clearing the current session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ code: "OTP_INVALID", error: "Invalid verification code." }, { status: 401 })));
    const { call, store } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: false, code: "OTP_INVALID", error: "Invalid verification code." });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("signs out locally when the server cannot confirm and suppresses the stale environment bearer", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fallback-fixture-token");
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: "Unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const { call, store } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    expect(await call("auth_logout")).toMatchObject({ ok: true, warning: expect.stringContaining("could not be confirmed"), session: { authenticated: false } });
    expect(fetch).toHaveBeenCalledWith(origin + "/auth/logout", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ Authorization: "Bearer fixture-token" }) }));
    expect(store.set).toHaveBeenCalledWith("aimagic", { token: null, email: null });
    expect(await call("auth_status")).toMatchObject({ authenticated: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not report a successful local sign-out when storage fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "Logged out" })));
    const { call, store, apply, notifySession } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    store.set.mockRejectedValueOnce(new Error("fixture disk error"));
    expect(await call("auth_logout")).toMatchObject({ ok: false, error: expect.stringContaining("Try again") });
    expect(apply).not.toHaveBeenCalled();
    expect(notifySession).not.toHaveBeenCalled();
  });
});
