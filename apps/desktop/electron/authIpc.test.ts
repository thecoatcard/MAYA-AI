import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Electron loads the native module without TypeScript.
import { registerAuthIpc } from "./authIpc.mjs";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const origin = "https://aimagicbackend.onrender.com";
const legacyCapabilities = () => Response.json({ statusCode: 404, error: "Not Found", message: "Route GET:/auth/capabilities not found" }, { status: 404 });
const scopedCapabilities = () => Response.json({ otp: { coatcardScoped: true } });
const codeSent = () => Response.json({ message: "Synthetic code delivered" });
type Call = (name: string, data?: unknown) => unknown;
/** Existing auth/session fixtures retain their original transport queues after a genuine simulated legacy issue call. */
async function issueLegacy(call: Call, email = "fixture@example.test") {
  const previous = globalThis.fetch;
  const issue = vi.fn().mockResolvedValueOnce(legacyCapabilities()).mockResolvedValueOnce(codeSent());
  vi.stubGlobal("fetch", issue);
  try { expect(await call("auth_request_otp", { email })).toMatchObject({ ok: true }); }
  finally { vi.stubGlobal("fetch", previous); }
}
function mockLegacyPreflight(fetch: (...args: any[]) => unknown) {
  vi.stubGlobal("fetch", (url: string, ...rest: unknown[]) => url === origin + "/auth/capabilities" ? Promise.resolve(legacyCapabilities()) : fetch(url, ...rest));
}
function setup(env: Record<string, string> = {}, packaged = false) {
  const callbacks = new Map<string, (...a: any[]) => unknown>();
  vi.stubEnv("AIMAGIC_EMAIL", "");
  const status = vi.fn(() => ({ available: true }));
  const checkOtpWrite = vi.fn(() => status().available ? { ok: true } : { ok: false, code: "STORAGE_UNAVAILABLE", error: "Secure storage is unavailable." });
  const store = { status, checkOtpWrite, env: () => env, set: vi.fn(async (_provider: string, updated: { token?: string | null; email?: string | null }) => {
    if ("token" in updated) env.AIMAGIC_TOKEN = updated.token ?? "";
    if ("email" in updated) env.AIMAGIC_EMAIL = updated.email ?? "";
  }) };
  const apply = vi.fn(async () => {});
  const notifySession = vi.fn();
  const notifyRemoteLogout = vi.fn();
  registerAuthIpc({ ipcMain: { handle: (name: string, fn: (...a: any[]) => unknown) => callbacks.set(name, fn) }, guard: () => {}, store, apply, notifySession, notifyRemoteLogout, packaged });
  return { call: (name: string, data?: unknown) => callbacks.get(name)!({}, data), store, apply, notifySession, notifyRemoteLogout };
}
describe("Electron auth gateway policy", () => {
  it("onboards with only an OTP and the secure vault, ignoring inherited session and origin", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "inherited-fixture-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.invalid");
    const fetch = vi.fn().mockResolvedValueOnce(legacyCapabilities()).mockResolvedValueOnce(Response.json({ message: "Code sent" }))
      .mockResolvedValueOnce(Response.json({ token: "vault-verified-session" }))
      .mockResolvedValueOnce(Response.json({ email: "fixture@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, store } = setup({ AIMAGIC_BASE_URL: "https://saved-nondefault.invalid" }, true);
    expect(await call("auth_status")).toMatchObject({ authenticated: false, baseUrl: origin });
    expect(fetch).not.toHaveBeenCalled();
    expect(await call("auth_request_otp", { email: "fixture@example.test" })).toMatchObject({ ok: true });
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" })).toMatchObject({ ok: true, session: { authenticated: true, email: "fixture@example.test" } });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/auth/capabilities", "/auth/login", "/auth/verify", "/v1/users/me"].map(route => origin + route));
    expect(fetch.mock.calls.map(([, options]) => new Headers(options.headers).get("authorization"))).toEqual([null, null, null, "Bearer vault-verified-session"]);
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
    await issueLegacy(call);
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
      .mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test", plan: "free" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test", plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, notifySession } = setup({ AIMAGIC_TOKEN: "old-fixture-token", AIMAGIC_EMAIL: "old@example.test" });
    const old = call("auth_status");
    await issueLegacy(call, "new@example.test");
    expect(await call("auth_verify_otp", { email: "new@example.test", otp: "123456" })).toMatchObject({ ok: true });
    if (kind === "success") resolveProfile(Response.json({ email: "old@example.test" }));
    else rejectProfile(new Error("old profile failed"));
    expect(await old).toMatchObject({ authenticated: true, email: "new@example.test", plan: "free" });
    expect(notifySession).toHaveBeenCalledOnce();
  });

  it("discards successful quota data from the previous token after sign-out", async () => {
    let resolveQuota!: (value: Response) => void;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({email:"old@example.test"}))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveQuota = resolve; }))
      .mockResolvedValueOnce(Response.json({ message: "Logged out" }));
    vi.stubGlobal("fetch", fetch);
    const { call } = setup({ AIMAGIC_TOKEN: "old-fixture-token" });
    const session = await call("auth_status") as {quotaScope:string};
    const old = call("auth_quota", session.quotaScope);
    expect(await call("auth_logout")).toMatchObject({ ok: true });
    resolveQuota(Response.json({ plan: "premium", remaining: 900 }));
    expect(await old).toMatchObject({ ok: false, code: "STALE_SESSION" });
  });
  it.each([403, 429, 503])("does not authenticate a saved credential on profile HTTP %s", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({}, { status }))
      .mockResolvedValueOnce(Response.json({ plan: "free" })));
    const { call, store } = setup({ AIMAGIC_TOKEN: "saved-fixture", AIMAGIC_EMAIL: "fixture@example.test" });
    expect(await call("auth_status")).toMatchObject({ authenticated: false, plan: null, quota: null, ...(status === 403 ? { verification: "denied" } : { verification: "unverified", offline: true }) });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("keeps a verified profile authenticated when quota is unavailable without guessing a Free plan", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ email: "verified@example.test" }))
      .mockRejectedValueOnce(new Error("quota unavailable")));
    const { call, store } = setup({ AIMAGIC_TOKEN: "saved-fixture" });
    expect(await call("auth_status")).toMatchObject({ authenticated: true, email: "verified@example.test", plan: null, quota: null });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("opens with verified profile before held quota and never treats quota 401 as an auth decision", async () => {
    let finishQuota!: (value:Response) => void;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({email:"a@example.test"}))
      .mockImplementationOnce(() => new Promise<Response>(resolve => {finishQuota=resolve;}))
      .mockResolvedValueOnce(Response.json({email:"a@example.test"}));
    vi.stubGlobal("fetch",fetch);
    const {call,store,notifySession} = setup({AIMAGIC_TOKEN:"fixture-token",AIMAGIC_EMAIL:"a@example.test"});
    const session = await call("auth_status") as {quotaScope:string};
    expect(session).toMatchObject({authenticated:true,quota:null,quotaScope:expect.any(String)});
    expect(fetch.mock.calls.map(([url])=>url)).toEqual([origin + "/v1/users/me"]);
    const pending = call("auth_quota",session.quotaScope);
    await expect(call("auth_status")).resolves.toMatchObject({authenticated:true,email:"a@example.test"});
    finishQuota(Response.json({code:"UNAUTHORIZED",error:"token_expired"},{status:401}));
    await expect(pending).resolves.toMatchObject({ok:false,code:"QUOTA_UNAVAILABLE"});
    expect(store.set).not.toHaveBeenCalled();
    expect(notifySession).not.toHaveBeenCalled();
  });

  it("reports OTP session verification unavailable without erasing the issued saved bearer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json({}, { status: 503 })));
    const { call, store, notifySession } = setup();
    await issueLegacy(call);
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: false, code: "SESSION_UNAVAILABLE", session: { authenticated: false, offline: true } });
    expect(store.set).toHaveBeenCalledOnce();
    expect(notifySession).not.toHaveBeenCalled();
  });
  it.each([
    ["token_expired","expired",true,true],
    ["session_superseded","superseded",false,true],
    ["invalid_token","invalid",false,true],
    ["account_unavailable","account-unavailable",false,false],
    ["unknown",undefined,false,false],
  ])("separates the exact denied profile reason %s from expiry", async (error, reason, expired, clears) => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error, code: "UNAUTHORIZED" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const { call, store, apply, notifySession } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    const result = await call("auth_status") as {expired?:boolean;sessionReason?:string};
    expect(result).toMatchObject({ authenticated: false });
    expect(result.sessionReason).toBe(reason);
    expect(result.expired === true).toBe(expired);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([origin + "/v1/users/me"]);
    if (clears) {
      expect(store.set).toHaveBeenCalledWith("aimagic", { token: null });
      expect(apply).toHaveBeenCalledOnce();
      expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ sessionReason:reason, authenticated:false }));
    } else expect(store.set).not.toHaveBeenCalled();
  });

  it.each([403, 503, 0])("DS24 does not promote a retained token after check failure %i", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      if (!status) throw Error("offline fixture");
      return Response.json({}, { status });
    }));
    const { call, store } = setup({ AIMAGIC_TOKEN: "retained-fixture-token" });
    expect(await call("auth_status")).toMatchObject({ authenticated: false, verification: status === 403 ? "denied" : "unverified" });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("DS27 reports saved verified sign-in separately and retry sends no OTP", async () => {
    const fetch = vi.fn().mockImplementation(async (url) => url.endsWith("/auth/verify")
      ? Response.json({ token: "fixture-token" })
      : Response.json({ email: "fixture@example.test", plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, store, apply } = setup();
    apply.mockRejectedValueOnce(Error("sidecar fixture"));
    await issueLegacy(call);
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: true, session: { authenticated: true, verification: "verified", sidecarSync: "pending" } });
    expect(await call("auth_status")).toMatchObject({ authenticated: true, sidecarSync: "ready" });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/auth/verify"))).toHaveLength(1);
    expect(store.set).toHaveBeenCalledOnce();
  });

  it("DS28 reports local clear before failed config delivery and does not replay logout", async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const { call, store, apply, notifySession } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    apply.mockImplementationOnce(async () => {
      await Promise.resolve();
      expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, sidecarSync: "pending" }));
      throw Error("sidecar fixture");
    });
    expect(await call("auth_logout")).toMatchObject({ ok: true, session: { authenticated: false, sidecarSync: "pending" } });
    expect(store.set).toHaveBeenCalledWith("aimagic", { token: null, email: null });
    expect(await call("auth_status")).toMatchObject({ authenticated: false, sidecarSync: "ready" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not report OTP success when the new session is rejected even if quota is offline", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ code: "UNAUTHORIZED", error:"token_expired" }, { status: 401 }))
      .mockRejectedValueOnce(new Error("fixture quota offline"));
    vi.stubGlobal("fetch", fetch);
    const { call, notifySession } = setup();
    await issueLegacy(call);
    expect(await call("auth_verify_otp", { email: "fixture@example.test", otp: "123456" }))
      .toMatchObject({ ok: false, code: "UNAUTHORIZED" });
    expect(notifySession).toHaveBeenCalledTimes(2);
    expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, expired: true, sidecarSync: "pending" }));
  });

  it("preserves fresh sign-in when old quota returns 401", async () => {
    let finishOld!: (response: Response) => void;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({email:"old@example.test"}))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce(Response.json({ token: "new-fixture-token" }))
      .mockResolvedValueOnce(Response.json({ email: "new@example.test" }))
      .mockResolvedValueOnce(Response.json({ plan: "free" }));
    vi.stubGlobal("fetch", fetch);
    const { call, store, notifySession } = setup({ AIMAGIC_TOKEN: "old-fixture-token" });
    const session = await call("auth_status") as {quotaScope:string};
    const old = call("auth_quota",session.quotaScope);
    await issueLegacy(call, "new@example.test");
    expect(await call("auth_verify_otp", { email: "new@example.test", otp: "123456" })).toMatchObject({ ok: true });
    finishOld(Response.json({ code: "UNAUTHORIZED" }, { status: 401 }));
    expect(await old).toMatchObject({ code: "STALE_SESSION" });
    const before = fetch.mock.calls.length;
    expect(await call("auth_quota", session.quotaScope)).toMatchObject({ code: "STALE_SESSION" });
    expect(fetch).toHaveBeenCalledTimes(before);
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(notifySession).toHaveBeenCalledTimes(1);
  });

  it("surfaces an invalid OTP without clearing the current session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ code: "OTP_INVALID", error: "Invalid verification code." }, { status: 401 })));
    const { call, store } = setup({ AIMAGIC_TOKEN: "fixture-token" });
    await issueLegacy(call);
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

describe("5B auth status and code delivery", () => {
  const form = { email: "fixture@example.test" };
  const zero = { plan: "free", used_today: 0, limit: 0, remaining: 0, reset_in_seconds: 0 };
  it("verifies identity despite an independently unavailable quota and rejects malformed quota", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => url.endsWith("/me")
      ? Response.json({ email: form.email }) : new Response("<html>fixture</html>")));
    const { call, store } = setup({ AIMAGIC_TOKEN: "synthetic-token" });
    const session = await call("auth_status") as {quotaScope:string};
    expect(session).toMatchObject({ authenticated: true, quota: null });
    expect(await call("auth_quota",session.quotaScope)).toMatchObject({ ok: false, code: "QUOTA_UNAVAILABLE" });
    expect(store.set).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(zero)));
    expect(await call("auth_quota",session.quotaScope)).toMatchObject({ ok: true, quota: zero });
  });
  it("does not request or verify an OTP without available secure storage", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { call, store } = setup();
    store.status.mockReturnValue({ available: false });
    expect(await call("auth_request_otp", form)).toMatchObject({ ok: false, code: "STORAGE_UNAVAILABLE" });
    expect(await call("auth_verify_otp", { ...form, otp: "000000" })).toMatchObject({ ok: false, code: "STORAGE_UNAVAILABLE" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("distinguishes delivery acknowledgement from malformed and non-JSON 2xx", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response("<html>fixture</html>"))
      .mockResolvedValueOnce(Response.json({ message: 32 }))
      .mockResolvedValueOnce(Response.json({ message: "Synthetic delivery confirmed" }));
    mockLegacyPreflight(fetch);
    const { call } = setup();
    expect(await call("auth_request_otp", form)).toMatchObject({ ok: false, code: "OTP_DELIVERY_UNCONFIRMED" });
    expect(await call("auth_request_otp", form)).toMatchObject({ ok: false, code: "OTP_DELIVERY_UNCONFIRMED" });
    expect(await call("auth_request_otp", form)).toMatchObject({ ok: true, message: "Synthetic delivery confirmed" });
  });
  it("exposes normalized delta/date retry timings and omits missing or invalid headers", async () => {
    const until = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60000);
    const fake = (value?: string) => Response.json({}, {status: 429, headers: value ? {"Retry-After": value} : {}});
    mockLegacyPreflight(vi.fn().mockResolvedValueOnce(fake("30")).mockResolvedValueOnce(fake(until.toUTCString()))
      .mockResolvedValueOnce(fake()).mockResolvedValueOnce(fake("12h")));
    const { call } = setup();
    const before = Date.now();
    const result = await call("auth_request_otp", form);
    expect(result).toMatchObject({ ok: false, retryAt: expect.any(Number) });
    const retryAt = (result as {retryAt: number}).retryAt;
    expect(retryAt).toBeGreaterThanOrEqual(before + 30000);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 30000);
    expect(await call("auth_request_otp", form)).toMatchObject({ ok: false, retryAt: until.valueOf() });
    expect(await call("auth_request_otp", form)).not.toHaveProperty("retryAt");
    expect(await call("auth_request_otp", form)).not.toHaveProperty("retryAt");
  });
});

describe("LA12 negotiated OTP scope", () => {
  const email = "Fixture@example.test";
  const otp = "123456";
  const ack = () => Response.json({ message: "Synthetic code delivered", session_client: "coatcard" });
  const parseBody = (init: {body?: string}) => JSON.parse(init.body ?? "{}") as Record<string, unknown>;
  it("checks the approved passive route and pins the dedicated scope through both receipts", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(scopedCapabilities()).mockResolvedValueOnce(ack())
      .mockResolvedValueOnce(Response.json({ token: "new-fixture-token", session_client: "coatcard" }))
      .mockResolvedValueOnce(Response.json({ email: email.toLowerCase() }))
      .mockResolvedValueOnce(Response.json({ plan:"free", used_today:0, limit:5, remaining:5, reset_in_seconds:0 }));
    vi.stubGlobal("fetch", fetch);
    const {call, store} = setup();
    expect(await call("auth_request_otp", {email})).toMatchObject({ok:true,email});
    expect(await call("auth_verify_otp", {email:email.toLowerCase(),otp})).toMatchObject({ok:true,session:{authenticated:true}});
    expect(fetch.mock.calls.map(([url])=>url)).toEqual(
      ["/auth/capabilities","/auth/login","/auth/verify","/v1/users/me"].map(path=>origin+path)
    );
    expect(fetch.mock.calls[0][1]).toMatchObject({method:"GET",redirect:"error"});
    expect(parseBody(fetch.mock.calls[0][1])).toEqual({});
    expect(parseBody(fetch.mock.calls[1][1])).toEqual({email,client:"coatcard"});
    expect(parseBody(fetch.mock.calls[2][1])).toEqual({email,otp,client:"coatcard"});
    expect(store.set).toHaveBeenCalledOnce();
  });

  it("uses the legacy protocol only on the exact legacy route signature", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(legacyCapabilities()).mockResolvedValueOnce(codeSent())
      .mockResolvedValueOnce(Response.json({token:"legacy-fixture-token"}))
      .mockResolvedValueOnce(Response.json({email}))
      .mockResolvedValueOnce(Response.json({plan:"free"}));
    vi.stubGlobal("fetch",fetch);
    const {call}=setup();
    expect(await call("auth_request_otp",{email})).toMatchObject({ok:true});
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:true});
    expect(parseBody(fetch.mock.calls[1][1])).toEqual({email});
    expect(parseBody(fetch.mock.calls[2][1])).toEqual({email,otp});
  });

  it.each([
    () => Response.json({}, {status:503}),
    () => new Response("<html>Router fixture</html>",{status:404}),
    () => Response.json({statusCode:404,error:"Not Found",message:"Another route not found"},{status:404}),
    () => Response.json({otp:{coatcardScoped:"true"}}),
    () => { throw new Error("synthetic network failure"); },
  ])("never sends an OTP when capability is ambiguous (case %#)",async fixture=>{
    const fetch=vi.fn(async()=>fixture());vi.stubGlobal("fetch",fetch);
    const {call}=setup();
    expect(await call("auth_request_otp",{email})).toMatchObject({ok:false,code:"OTP_PROTOCOL_UNAVAILABLE"});
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it("rejects a missing dedicated login receipt without retrying legacy or allowing verify",async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(scopedCapabilities()).mockResolvedValueOnce(codeSent());
    vi.stubGlobal("fetch",fetch);
    const {call}=setup();
    expect(await call("auth_request_otp",{email})).toMatchObject({ok:false,code:"OTP_DELIVERY_UNCONFIRMED"});
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(fetch.mock.calls.map(([url])=>url)).toEqual([origin+"/auth/capabilities",origin+"/auth/login"]);
  });

  it("rejects a mismatched verify receipt and never saves or silently re-verifies", async () => {
    const fetch=vi.fn().mockResolvedValueOnce(scopedCapabilities()).mockResolvedValueOnce(ack())
      .mockResolvedValueOnce(Response.json({token:"fixture-wrong-scope",session_client:"flow"}));
    vi.stubGlobal("fetch",fetch);
    const {call,store}=setup();
    expect(await call("auth_request_otp",{email})).toMatchObject({ok:true});
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_VERIFY_UNCONFIRMED"});
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(fetch.mock.calls.map(([url])=>url)).toEqual([origin+"/auth/capabilities",origin+"/auth/login",origin+"/auth/verify"]);
    expect(store.set).not.toHaveBeenCalled();
  });

  it("fences a valid issue receipt to its email, origin and current signed-in identity",async()=>{
    const env={AIMAGIC_TOKEN:"current-synthetic-session",AIMAGIC_EMAIL:"first@example.test"};
    const fetch=vi.fn().mockResolvedValueOnce(scopedCapabilities()).mockResolvedValueOnce(ack());
    vi.stubGlobal("fetch",fetch);
    const {call}=setup(env);
    expect(await call("auth_request_otp",{email})).toMatchObject({ok:true});
    expect(await call("auth_verify_otp",{email:"other@example.test",otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(await call("auth_verify_otp",{email,otp,baseUrl:"https://other.example.test"})).toMatchObject({ok:false});
    env.AIMAGIC_EMAIL="second@example.test";
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["send","verify"])("does not replay or switch protocol after a lost %s response",async stage=>{
    const fetch=vi.fn().mockResolvedValueOnce(scopedCapabilities());
    if(stage==="verify") fetch.mockResolvedValueOnce(ack());
    fetch.mockRejectedValueOnce(new Error("lost synthetic response"));
    vi.stubGlobal("fetch",fetch);
    const {call,store}=setup();
    if(stage==="send") expect(await call("auth_request_otp",{email})).toMatchObject({ok:false,code:"OTP_DELIVERY_UNCONFIRMED"});
    else {
      expect(await call("auth_request_otp",{email})).toMatchObject({ok:true});
      expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_VERIFY_UNCONFIRMED"});
    }
    expect(await call("auth_verify_otp",{email,otp})).toMatchObject({ok:false,code:"OTP_REQUEST_REQUIRED"});
    expect(fetch).toHaveBeenCalledTimes(stage==="send" ? 2 : 3);
    expect(store.set).not.toHaveBeenCalled();
  });
});

describe("LA19 local-first sign-out", () => {
  it("clears and publishes sign-out before any server response, sends only the captured old bearer, and cannot return a newer identity to the old caller", async () => {
    const first = "old-synthetic-auth";
    const second = "new-synthetic-auth";
    const { call, store, notifySession, notifyRemoteLogout } = setup({ AIMAGIC_TOKEN:first, AIMAGIC_EMAIL:"first@example.test" });
    let complete!: (response: Response) => void;
    const fetch = vi.fn().mockImplementationOnce((_url, init) => {
      expect(store.env().AIMAGIC_TOKEN).toBe("");
      expect(notifySession).toHaveBeenCalledWith(expect.objectContaining({ authenticated:false }));
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + first);
      return new Promise(resolve => { complete = resolve; });
    }).mockResolvedValueOnce(Response.json({token:second}))
      .mockResolvedValueOnce(Response.json({email:"second@example.test"}))
      .mockResolvedValueOnce(Response.json({plan:"free"}));
    vi.stubGlobal("fetch", fetch);
    const signingOut = call("auth_logout");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await issueLegacy(call, "second@example.test");
    expect(await call("auth_verify_otp", {email:"second@example.test",otp:"123456"})).toMatchObject({ok:true});
    complete(Response.json({error:"synthetic remote outage"},{status:503}));
    expect(await signingOut).toMatchObject({ok:true,warning:expect.stringContaining("could not be confirmed")});
    expect(await signingOut).not.toHaveProperty("session");
    expect(notifyRemoteLogout).not.toHaveBeenCalled();
    expect(store.env().AIMAGIC_TOKEN).toBe(second);
  });

  it("does not send logout when local storage was not cleared", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const {call,store} = setup({AIMAGIC_TOKEN:"fake-local-bearer"});
    store.set.mockRejectedValueOnce(new Error("synthetic storage readonly"));
    expect(await call("auth_logout")).toMatchObject({ok:false});
    expect(fetch).not.toHaveBeenCalled();
    expect(store.env().AIMAGIC_TOKEN).toBe("fake-local-bearer");
  });

  it("does not claim remote sign-out from a malformed success response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("synthetic proxy success")));
    const {call,notifyRemoteLogout}=setup({AIMAGIC_TOKEN:"raw-fake-session"});
    expect(await call("auth_logout")).toMatchObject({ok:true,session:{authenticated:false},warning:expect.stringContaining("could not be confirmed")});
    expect(notifyRemoteLogout).toHaveBeenCalledExactlyOnceWith("unconfirmed");
  });
});

describe("LA24 verify protected local storage before every OTP network action", () => {
  it.each(["STORAGE_CORRUPT","STORAGE_UNWRITABLE"])("keeps existing data and sends nothing when storage reports %s", async code => {
    const fetch=vi.fn();
    vi.stubGlobal("fetch",fetch);
    const {call,store}=setup({AIMAGIC_TOKEN:"old-synthetic-session"});
    store.checkOtpWrite.mockReturnValue({ok:false,code,error:"Synthetic storage failure"});
    expect(await call("auth_request_otp",{email:"fixture@example.test"})).toMatchObject({ok:false,code});
    expect(await call("auth_verify_otp",{email:"fixture@example.test",otp:"123456"})).toMatchObject({ok:false,code});
    expect(fetch).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
    expect(store.env().AIMAGIC_TOKEN).toBe("old-synthetic-session");
  });

  it("does not POST when storage becomes unwritable while capability discovery is pending", async () => {
    let answer!: (r:Response)=>void;
    const fetch=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{answer=resolve;}));
    vi.stubGlobal("fetch",fetch);
    const {call,store}=setup();
    const request=call("auth_request_otp",{email:"fixture@example.test"});
    expect(fetch).toHaveBeenCalledOnce();
    store.checkOtpWrite.mockReturnValue({ok:false,code:"STORAGE_UNWRITABLE",error:"Synthetic permissions changed"});
    answer(scopedCapabilities());
    expect(await request).toMatchObject({ok:false,code:"STORAGE_UNWRITABLE"});
    expect(fetch).toHaveBeenCalledOnce();
  });
});
