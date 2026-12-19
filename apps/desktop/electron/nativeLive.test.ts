import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error Electron main JavaScript is loaded natively.
import { nativeLiveController, nativeLiveVault, LIVE_DISCLOSURE, LIVE_RECOVERY_DISCLOSURE } from "./nativeLive.mjs";

const origin = "https://aimagicbackend.onrender.com";
const now = Date.UTC(2026, 0, 1);
const email = "fixture@example.test";
const token = "legacy-test-token-fixture";
const access = "native-access-token-fixture";
const refresh = "native-refresh-token-fixture";
const registration = { product: "coatcard", installation_id: "device-fixture", access_token: access, refresh_token: refresh, access_expires_in: 900 };
const saved = { account: email, installationId: registration.installation_id, accessToken: access, refreshToken: refresh, expiresAt: now + 900_000 };
const response = (body: object, status = 200) => Response.json(body, { status });

type SavedDevice = typeof saved & { refreshExpiresAt?: number };
function setup(existing: SavedDevice | null = null, clock = () => now, version = "0.2.0") {
  let data = existing;
  const auth = vi.fn(() => ({ AIMAGIC_TOKEN: token, AIMAGIC_BASE_URL: origin }));
  const vault = {
    available: vi.fn(() => true), load: vi.fn(() => data),
    save: vi.fn((value: SavedDevice) => { data = value; }),
    clear: vi.fn(() => { data = null; }),
    ensureWritable: vi.fn(() => {}),
  };
  const confirm = vi.fn(async (_message: string) => true);
  const deliver = vi.fn(async (_identity: unknown) => {});
  const fetch = vi.fn<typeof globalThis.fetch>();
  const live = nativeLiveController({ auth, vault, confirm, deliver, fetch, platform: "windows", version, now: clock });
  return { auth, vault, confirm, deliver, fetch, live };
}

describe("explicit Coatcard Live enrollment", () => {
  it("hands the running Electron version to the sidecar, not a previously enrolled version", async () => {
    const local = {...saved, appVersion:"1.0.0"};
    const s = setup(local,()=>now,"2.9.0-rc.1+build");
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({product:"coatcard",capabilities:{live:true}}));
    expect(await s.live.prepare()).toEqual({ok:true});
    expect(s.deliver).toHaveBeenCalledExactlyOnceWith({
      installationId:saved.installationId,accessToken:access,appVersion:"2.9.0-rc.1+build",
    });
    expect(s.fetch.mock.calls.every(([,init])=>!new Headers(init?.headers).has("X-Coatcard-App-Version"))).toBe(true);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it("keeps native authorization intact when the running version cannot be safely sent", async () => {
    const s = setup(saved,()=>now,"unstructured private fixture");
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({product:"coatcard",capabilities:{live:true}}));
    expect(await s.live.prepare()).toEqual({ok:true});
    expect(s.deliver).toHaveBeenCalledExactlyOnceWith({installationId:saved.installationId,accessToken:access});
  });
  it("reports unreadable local data without modifying the original encrypted bytes or trying enrollment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "coatcard-live-unreadable-"));
    try {
      const file = join(dir, "voice.vault");
      const original = Buffer.from("synthetic unreadable ciphertext").toString("base64");
      await writeFile(file, original);
      const decryptString = vi.fn(() => { throw Error("fixture key unavailable"); });
      const vault = nativeLiveVault({file, safeStorage: {isEncryptionAvailable: () => true, decryptString}});
      const s = setup();
      const live = nativeLiveController({ auth:s.auth, vault, confirm:s.confirm, deliver:s.deliver, fetch:s.fetch, platform:"windows", version:"fixture" });
      s.fetch.mockImplementation(async () => response({ email }));
      expect(await live.status()).toMatchObject({ reason:"storage-unreadable", enrolled:false });
      expect(await live.enroll()).toMatchObject({ reason:"storage-unreadable", ok:false });
      expect(await live.prepare()).toMatchObject({ reason:"storage-unreadable", ok:false });
      expect(await readFile(file,"utf8")).toBe(original);
      expect(s.fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(origin + "/auth/me"));
      expect(s.confirm).not.toHaveBeenCalled();
    } finally { await rm(dir,{recursive:true, force:true}); }
  });

  it("requires informed consent before replacing account A locally for B and never silently enrolls when A returns", async () => {
    const b = "second@example.test";
    const s = setup(saved);
    let current = b;
    s.auth.mockImplementation(() => ({ AIMAGIC_BASE_URL:origin, AIMAGIC_TOKEN: current === b ? "second-legacy-fixture-token" : token }));
    s.fetch.mockImplementation(async (url, init) => String(url).endsWith("/auth/me") ? response({ email:current })
      : init?.method === "POST" ? response({ ...registration, installation_id:"second-fixture-device", user:{email:b} })
      : response({ available:true }));
    s.confirm.mockResolvedValueOnce(false);
    expect(await s.live.enroll()).toEqual({ ok:false, cancelled:true });
    expect(s.confirm.mock.calls[0][0]).toMatch(/different AiMagic account.*replaces.*does not revoke/);
    expect(s.confirm.mock.calls[0][0]).not.toContain(email);
    expect(s.vault.load()).toEqual(saved);
    expect(await s.live.enroll()).toEqual({ok:true});
    expect(s.vault.load()).toMatchObject({account:b,installationId:"second-fixture-device"});
    current = email;
    expect(await s.live.status()).toMatchObject({ enrolled:false, available:true });
    expect(s.fetch.mock.calls.filter(([, init]) => init?.method==="POST")).toHaveLength(1);
    expect(s.vault.clear).not.toHaveBeenCalled();
  });

  it.each([
    () => new Response('{"installation_id":', { status: 200 }),
    () => response({ product:"coatcard" }, 201),
    () => response({ ...registration, user:{email:"second@example.test"} }, 201),
  ])("preserves the old enrollment on an ambiguous accepted receipt", async (receipt) => {
    const previous = { ...saved, account: "second@example.test" };
    const s = setup(previous);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(receipt());
    expect(await s.live.enroll()).toMatchObject({ ok:false, reason:"enrollment-unknown", error:expect.stringContaining("Check your AiMagic devices") });
    expect(s.vault.load()).toEqual(previous);
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.fetch.mock.calls.filter(([, init]) => init?.method==="POST")).toHaveLength(1);
  });

  it.each([
    [409, "SESSION_SUPERSEDED", "superseded", "Another Coatcard installation"],
    [403, "ACCOUNT_UNAVAILABLE", "account-denied", "Check your account access"],
    [503, "GATEWAY_UNAVAILABLE", "gateway-unavailable", "Check Live Voice setup"],
    [503, "UNAVAILABLE", "check-failed", "enrollment service is temporarily unavailable"],
    [500, "UNEXPECTED", "enrollment-unknown", "Check your AiMagic devices"],
  ])("gives bounded enrollment recovery for %s %s without another POST", async (status, code, reason, copy) => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({code,error:"raw service details not displayed"},status));
    expect(await s.live.enroll()).toMatchObject({ok:false,reason,error:expect.stringContaining(copy)});
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });
  it("stores the authoritative renewal expiration and never posts expired material after restart", async () => {
    const s = setup();
    const refreshExpiry = now + 1_800_000;
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({ ...registration, refresh_expires_at: new Date(refreshExpiry).toISOString() }, 201));
    expect(await s.live.enroll()).toEqual({ ok: true });
    const stored = s.vault.load();
    expect(stored).toMatchObject({ refreshExpiresAt: refreshExpiry });

    const restarted = setup(stored, () => refreshExpiry);
    restarted.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({ email }));
    expect(await restarted.live.status()).toMatchObject({ reason: "renewal-expired", canRecover: true });
    expect(await restarted.live.prepare()).toMatchObject({ ok: false, reason: "renewal-expired" });
    expect(restarted.fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(restarted.vault.save).not.toHaveBeenCalled();
    expect(restarted.confirm).not.toHaveBeenCalled();
  });

  it.each(["malformed", new Date(now).toISOString()])("never stores a receipt with invalid or already expired renewal (%s)", async (expires) => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({ ...registration, refresh_expires_at: expires }, 201));
    expect(await s.live.enroll()).toMatchObject({ ok: false });
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });

  it("rechecks renewal expiry after the availability wait, before creating the pending marker", async () => {
    let current = now;
    const s = setup({ ...saved, expiresAt: now, refreshExpiresAt: now + 5 }, () => current);
    s.fetch.mockResolvedValueOnce(response({ email })).mockImplementationOnce(async () => {
      current += 5;
      return response({ available: true });
    });
    expect(await s.live.prepare()).toMatchObject({ reason: "renewal-expired" });
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it.each([
    [401, { error: "account_unavailable" }, "account-denied"],
    [401, { error: "unknown" }, undefined],
    [503, { error: "temporary" }, undefined],
  ])("never rotates on an exact denial or unrecognized status (%s %j)", async (code, body, reason) => {
    const s = setup(saved);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response(body, code));
    const result = await s.live.prepare();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(reason);
    expect(s.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it.each([
    [503, { error: "Unavailable" }, "check-failed"],
    [200, {}, "check-failed"],
    [401, { error: "invalid_token" }, "sign-in"],
    [401, { error: "session_superseded" }, "sign-in"],
    [403, { code: "ACCOUNT_BLOCKED" }, "account-denied"],
  ])("keeps profile check failures distinct from confirmed sign-in and account states (%s)", async (code, body, reason) => {
    const s = setup(saved);
    s.fetch.mockImplementation(async () => response(body, code));
    expect(await s.live.status()).toMatchObject({ available: false, reason });
    expect(await s.live.prepare()).toMatchObject({ ok: false, reason });
    expect(await s.live.enroll()).toMatchObject({ ok: false, reason });
    expect(s.fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(origin + "/auth/me"));
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.confirm).not.toHaveBeenCalled();
  });
  it.each([
    [200, { product: "coatcard", capabilities: { live: true } }, "enrolled", true],
    [401, { error: "installation_revoked", code: "UNAUTHORIZED" }, "revoked", false],
    [401, { error: "token_expired", code: "UNAUTHORIZED" }, "enrolled", true],
    [503, { error: "unavailable" }, "unavailable", false],
  ] as const)("checks saved native enrollment remotely without rotation or writes (%s)", async (status, body, enrollment, enrolled) => {
    const s = setup(saved);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response(body, status));
    expect(await s.live.status()).toMatchObject({ available: status === 200, enrolled, enrollment });
    expect(s.fetch.mock.calls.map(([url]) => url)).toEqual([
      origin + "/auth/me", origin + "/auth/v2/coatcard/live/availability", origin + "/v1/ai/status",
    ]);
    expect(new Headers(s.fetch.mock.calls[2][1]?.headers).get("authorization")).toBe("Bearer " + access);
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it("does not probe saved native credentials when the deployment is off or the saved token locally expired", async () => {
    const off = setup(saved);
    off.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: false }));
    expect(await off.live.status()).toMatchObject({ enrolled: false, enrollment: "unavailable" });
    expect(off.fetch).toHaveBeenCalledTimes(2);

    const expired = setup({ ...saved, expiresAt: now, refreshExpiresAt:now + 60_000 });
    expired.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
    expect(await expired.live.status()).toMatchObject({ available:false, enrolled:true, enrollment:"enrolled", reason:"renewal-needed" });
    expect(expired.fetch).toHaveBeenCalledTimes(2);
    expired.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
    expect(await expired.live.enroll()).toMatchObject({ ok:false, reason:"renewal-needed" });
    expect(expired.confirm).not.toHaveBeenCalled();
  });
  it("fails closed on absent deployment preflight without consent, enrollment or stored writes", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({}, 404));
    expect(await s.live.enroll()).toMatchObject({ ok: false });
    expect(s.confirm).not.toHaveBeenCalled();
    expect(s.fetch.mock.calls.map(([url]) => url)).toEqual([origin + "/auth/me", origin + "/auth/v2/coatcard/live/availability"]);
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("asks for explicit device-displacement consent, and cancel changes nothing", async () => {
    const s = setup();
    s.confirm.mockResolvedValue(false);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
    expect(await s.live.enroll()).toEqual({ ok: false, cancelled: true });
    expect(s.confirm).toHaveBeenCalledWith(LIVE_DISCLOSURE);
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it("uses guarded enrollment but never returns or forwards tokens to the renderer", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response(registration, 201));
    expect(await s.live.enroll()).toEqual({ ok: true });
    const [url, init] = s.fetch.mock.calls[2];
    expect(url).toBe(origin + "/auth/v2/installations/session");
    expect(init).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer " + token } });
    expect(JSON.parse(String(init?.body))).toEqual({ product: "coatcard", purpose: "coatcard_live", platform: "windows", version: "0.2.0" });
    expect(s.vault.save).toHaveBeenCalledWith(saved);
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("does not send enrollment if the encrypted vault is not writable", async () => {
    const s = setup();
    s.vault.ensureWritable.mockImplementation(() => { throw new Error("fixture permission denied"); });
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
    expect(await s.live.enroll()).toMatchObject({ ok: false, error: expect.stringContaining("Secure") });
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it("reports local persistence failure after accepted enrollment without reissuing it", async () => {
    const s = setup();
    s.vault.save.mockImplementation(() => { throw new Error("fixture disk full"); });
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response(registration, 201));
    expect(await s.live.enroll()).toMatchObject({ ok: false, error: expect.stringContaining("accepted enrollment") });
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("warns that enrollment is uncertain after a lost reply and never retries automatically", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockRejectedValueOnce(new Error("fixture response lost"));
    expect(await s.live.enroll()).toMatchObject({ ok: false, error: expect.stringContaining("Check your AiMagic devices") });
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it("does not retry unguarded after server readiness changes after consent", async () => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({ code: "GATEWAY_UNAVAILABLE" }, 503));
    expect(await s.live.enroll()).toMatchObject({ ok: false });
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("requires native Coatcard entitlement, never legacy Web capability or auto-enrollment", async () => {
    const s = setup(saved);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ product: "web", capabilities: { live: true } }))
      .mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ product: "coatcard", capabilities: { live: true } }));
    expect(await s.live.prepare()).toMatchObject({ ok: false });
    expect(s.deliver).not.toHaveBeenCalled();
    expect(await s.live.prepare()).toEqual({ ok: true });
    expect(s.deliver).toHaveBeenCalledExactlyOnceWith({ installationId: saved.installationId, accessToken: access, appVersion: "0.2.0" });
    expect(s.fetch.mock.calls[3][1]?.headers).toMatchObject({ Authorization: "Bearer " + access });
    expect(s.confirm).not.toHaveBeenCalled();
    expect(s.vault.save).not.toHaveBeenCalled();
  });

  it("recovers once when the gateway rejects a locally fresh access token", async () => {
    const original = { ...saved, expiresAt: now + 15 * 60_000 };
    const s = setup(original);
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ error: "token_expired" }, 401))
      .mockResolvedValueOnce(response({ available: true })).mockResolvedValueOnce(response({ ...registration, access_token: "rotated-native-access-token", refresh_token: "rotated-native-refresh-token" }))
      .mockResolvedValueOnce(response({ product: "coatcard", capabilities: { live: true } }));
    expect(await s.live.prepare()).toEqual({ ok: true });
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.vault.save).toHaveBeenCalledTimes(2);
    expect(s.vault.save).toHaveBeenNthCalledWith(1, { ...original, rotationPending: true });
    expect(s.vault.save).toHaveBeenNthCalledWith(2, { ...saved, accessToken: "rotated-native-access-token", refreshToken: "rotated-native-refresh-token" });
    expect(s.deliver).toHaveBeenCalledOnce();
  });

  it("rotates an expiring native token once and persists the new installation pair before handoff", async () => {
    const original = { ...saved, expiresAt: now + 5 * 60_000, refreshExpiresAt: now + 60_000 };
    const s = setup(original);
    const refreshExpiresAt = now + 1_800_000;
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockResolvedValueOnce(response({ ...registration, access_token: "rotated-native-access-token", refresh_token: "rotated-native-refresh-token", refresh_expires_at: new Date(refreshExpiresAt).toISOString() }))
      .mockResolvedValueOnce(response({ product: "coatcard", capabilities: { live: true } }));
    expect(await s.live.prepare()).toEqual({ ok: true });
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.vault.save).toHaveBeenNthCalledWith(1, { ...original, rotationPending: true });
    expect(s.vault.save).toHaveBeenNthCalledWith(2, { ...saved, accessToken: "rotated-native-access-token", refreshToken: "rotated-native-refresh-token", refreshExpiresAt });
    const [url, init] = s.fetch.mock.calls[2];
    expect(url).toBe(origin + "/auth/v2/installations/refresh");
    expect(JSON.parse(String(init?.body))).toEqual({ installation_id: saved.installationId, refresh_token: refresh });
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  });

  it("never retries a refresh token with an uncertain result and leaves legacy chat alone", async () => {
    const s = setup({ ...saved, expiresAt: now });
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockRejectedValueOnce(new Error("fixture disconnected")).mockResolvedValueOnce(response({ email }));
    expect(await s.live.prepare()).toMatchObject({ ok: false });
    expect(await s.live.prepare()).toMatchObject({ ok: false, error: expect.stringContaining("Could not confirm") });
    expect(s.fetch.mock.calls.filter(([url]) => String(url).endsWith("/refresh"))).toHaveLength(1);
    expect(s.vault.load()).toMatchObject({ refreshToken: refresh, rotationPending: true });
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
    expect(s.auth()).toMatchObject({ AIMAGIC_TOKEN: token });
  });

  it("preserves the usable original on a definite pre-dispatch storage failure", async () => {
    const old = { ...saved, expiresAt: now + 1000 };
    for (const seam of ["ensureWritable", "save"] as const) {
      const s = setup(old);
      s.vault[seam].mockImplementationOnce(() => { throw new Error("fixture disk failure"); });
      s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
      expect(await s.live.prepare()).toMatchObject({ ok: false, error: expect.stringContaining("Secure") });
      expect(s.fetch).toHaveBeenCalledTimes(2);
      expect(s.vault.load()).toEqual(old);
      expect(s.vault.clear).not.toHaveBeenCalled();
    }
  });

  it("does not hand off a replacement after logout or re-enroll when explicit recovery is declined", async () => {
    const expired = { ...saved, expiresAt: now };
    const s = setup(expired);
    let reply!: (value: Response) => void;
    s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
      .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const preparing = s.live.prepare();
    await vi.waitFor(() => expect(s.fetch).toHaveBeenCalledTimes(3));
    await s.live.invalidate();
    reply(response({ ...registration, refresh_token: "different-refresh-token-fixture" }));
    expect(await preparing).toMatchObject({ ok: false });
    expect(s.deliver.mock.calls).toEqual([[null]]);
    expect(s.vault.load()).toEqual({ ...expired, rotationPending: true });
    const restarted = setup(s.vault.load());
    restarted.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
    restarted.confirm.mockResolvedValueOnce(false);
    expect(await restarted.live.enroll()).toEqual({ ok: false, cancelled: true });
    expect(restarted.confirm).toHaveBeenCalledExactlyOnceWith(LIVE_RECOVERY_DISCLOSURE);
    expect(restarted.vault.save).not.toHaveBeenCalled();
    expect(restarted.fetch).toHaveBeenCalledTimes(2);
  });

  const replacement = {
    ...registration,
    access_token: "fresh-native-access-fixture",
    refresh_token: "fresh-native-refresh-fixture",
    refresh_expires_at: new Date(now + 1_800_000).toISOString(),
    user: { email },
  };

  it("saves a complete same-account renewal after capture Stop, but does not probe or hand the credential to that start", async () => {
    const old = { ...saved, expiresAt: now };
    const s = setup(old);
    let reply!: (value:Response)=>void;
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}))
      .mockImplementationOnce(()=>new Promise(resolve=>{ reply=resolve; }));
    const preparing = s.live.prepare();
    await vi.waitFor(()=>expect(s.fetch).toHaveBeenCalledTimes(3));
    await s.live.cancelCapture();
    reply(response(replacement));
    expect(await preparing).toEqual({ok:false,error:"Voice start was cancelled."});
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.deliver.mock.calls).toEqual([[null]]);
    expect(s.vault.load()).toMatchObject({ refreshToken:replacement.refresh_token, refreshExpiresAt: now + 1_800_000 });
    expect(s.vault.load()).not.toHaveProperty("rotationPending");

    s.fetch.mockResolvedValueOnce(response({email}))
      .mockResolvedValueOnce(response({product:"coatcard",capabilities:{live:true}}));
    expect(await s.live.prepare()).toEqual({ok:true});
    expect(s.deliver.mock.calls).toEqual([[null],[{installationId:saved.installationId,accessToken:replacement.access_token,appVersion:"0.2.0"}]]);
    expect(s.fetch.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
  });

  it.each(["unmatched account","unmatched installation","weak receipt","changed vault","hard account generation"])(
    "does not reconcile ambiguous or obsolete renewal after Stop (%s)", async (scenario) => {
      const old = { ...saved, expiresAt:now };
      const s = setup(old);
      let reply!: (value:Response)=>void;
      s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}))
        .mockImplementationOnce(()=>new Promise(resolve=>{ reply=resolve; }));
      const preparing = s.live.prepare();
      await vi.waitFor(()=>expect(s.fetch).toHaveBeenCalledTimes(3));
      await s.live.cancelCapture();
      if (scenario === "changed vault") s.vault.save({...saved,installationId:"alternate-fixture"});
      if (scenario === "hard account generation") await s.live.invalidate();
      const expected = s.vault.load();
      const writes = s.vault.save.mock.calls.length;
      reply(response(scenario === "unmatched account" ? {...replacement,user:{email:"other@example.test"}}
        : scenario === "unmatched installation" ? {...replacement,installation_id:"other-fixture"}
        : scenario === "weak receipt" ? {...replacement,refresh_expires_at:undefined} : replacement));
      expect(await preparing).toMatchObject({ok:false});
      expect(s.vault.load()).toEqual(expected);
      expect(s.vault.save).toHaveBeenCalledTimes(writes);
      expect(s.deliver.mock.calls.every(([identity])=>identity===null)).toBe(true);
      expect(s.fetch).toHaveBeenCalledTimes(3);
    },
  );

  it("cancels both a pending preflight and a previously queued start without dispatching renewal", async () => {
    const s = setup({...saved,expiresAt:now});
    let finish!: (value:Response)=>void;
    s.fetch.mockResolvedValueOnce(response({email})).mockImplementationOnce(()=>new Promise(resolve=>{ finish=resolve; }));
    const first=s.live.prepare(), queued=s.live.prepare();
    await vi.waitFor(()=>expect(s.fetch).toHaveBeenCalledTimes(2));
    await s.live.cancelCapture();
    finish(response({available:true}));
    expect(await Promise.all([first,queued])).toEqual(Array(2).fill({ok:false,error:"Voice start was cancelled."}));
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.deliver.mock.calls).toEqual([[null]]);
  });

  it("preserves authoritative revocation across restart; a malformed replacement remains uncertain", async () => {
    for (const revoked of [false, true]) {
      const s = setup({ ...saved, expiresAt: now });
      s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }))
        .mockResolvedValueOnce(revoked ? response({ error: "installation_revoked" }, 401)
          : response({ ...registration, installation_id: "wrong-fixture" }));
      expect(await s.live.prepare()).toMatchObject({ ok: false });
      expect(s.vault.load()).toEqual({ ...saved, expiresAt: now, rotationPending: true, ...(revoked ? { revocationConfirmed: true } : {}) });
      const restarted = setup(s.vault.load());
      restarted.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available: true }));
      expect(await restarted.live.status()).toMatchObject(revoked ? { reason: "revoked", canReenroll: true } : { reason: "renewal-unknown", canRecover: true });
      expect(restarted.vault.clear).not.toHaveBeenCalled();
      expect(restarted.vault.save).not.toHaveBeenCalled();
      expect(s.deliver).not.toHaveBeenCalled();
    }
  });

  it("cancels pending authorization without passing a native token to the sidecar", async () => {
    const s = setup(saved);
    let reply!: (value: Response) => void;
    s.fetch.mockResolvedValueOnce(response({ email })).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const preparing = s.live.prepare();
    await vi.waitFor(() => expect(s.fetch).toHaveBeenCalledTimes(2));
    await s.live.invalidate();
    reply(response({ product: "coatcard", capabilities: { live: true } }));
    expect(await preparing).toMatchObject({ ok: false });
    expect(s.deliver.mock.calls).toEqual([[null]]);
  });

  it("stores only safeStorage ciphertext rather than a plaintext native credential file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "coatcard-live-vault-test-"));
    try {
      const file = join(dir, "isolated.vault");
      let protectedFixture = "";
      const vault = nativeLiveVault({ file, safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value: string) => { protectedFixture = value; return Buffer.from("ciphertext fixture"); },
        decryptString: (value: Buffer) => { expect(value.toString()).toBe("ciphertext fixture"); return protectedFixture; },
      } });
      vault.save(saved);
      expect((await readFile(file, "utf8"))).toBe(Buffer.from("ciphertext fixture").toString("base64"));
      expect(vault.load()).toEqual(saved);
      vault.clear();
      expect(vault.load()).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

it("shows authoritative revocation without writing, then requires fresh consent for one recovery", async () => {
  const s = setup(saved);
  const preflight = () => s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}))
    .mockResolvedValueOnce(response({error:"installation_revoked"},401));
  preflight();
  expect(await s.live.status()).toMatchObject({available:false,enrolled:false,reason:"revoked",canReenroll:true});
  expect(s.confirm).not.toHaveBeenCalled();
  expect(s.vault.save).not.toHaveBeenCalled();
  expect(s.vault.clear).not.toHaveBeenCalled();
  s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}));
  s.confirm.mockResolvedValueOnce(false);
  expect(await s.live.enroll()).toEqual({ok:false,cancelled:true});
  expect(s.vault.load()).toEqual(saved);
  s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}))
    .mockResolvedValueOnce(response({...registration,installation_id:"new-fixture-device"},201));
  expect(await s.live.enroll()).toEqual({ok:true});
  expect(s.confirm).toHaveBeenCalledTimes(2);
  expect(s.fetch.mock.calls.filter(([url])=>String(url).endsWith("/installations/session"))).toHaveLength(1);
  expect(s.vault.save).toHaveBeenCalledOnce();
  expect(s.deliver).not.toHaveBeenCalled();
});

it("does not treat generic auth rejection or temporary outages as revocation", async () => {
  const s = setup(saved);
  for (const result of [response({error:"unverified"},401), response({error:"fixture unavailable"},503)]) {
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true})).mockResolvedValueOnce(result);
    expect(await s.live.enroll()).toMatchObject({ok:false});
  }
  expect(s.confirm).not.toHaveBeenCalled();
  expect(s.vault.save).not.toHaveBeenCalled();
  expect(s.vault.clear).not.toHaveBeenCalled();
});

describe("missing local Live enrollment explains the actual prerequisite", () => {
  const cases = [
    [200, {available:true}, "not-enrolled"],
    [200, {available:false}, "gateway-unavailable"],
    [401, {}, "sign-in"],
    [503, {}, "check-failed"],
    [200, {}, "check-failed"],
  ] as const;
  it.each(cases)("distinguishes preflight %i %j before opening any voice session", async (code, body, reason) => {
    const s = setup();
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response(body, code));
    expect(await s.live.prepare()).toMatchObject({ok:false,reason});
    expect(s.fetch.mock.calls.map(([url])=>url)).toEqual([origin+"/auth/me",origin+"/auth/v2/coatcard/live/availability"]);
    expect(s.confirm).not.toHaveBeenCalled();
    expect(s.vault.save).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
  });
  it("does not treat a different account's installed device as ready or alter its saved record", async () => {
    const other = {...saved,account:"other-fixture@example.test"};
    const s = setup(other);
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}));
    expect(await s.live.prepare()).toMatchObject({ok:false,reason:"not-enrolled"});
    expect(s.vault.load()).toEqual(other);
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.vault.save).not.toHaveBeenCalled();
  });
});

describe("explicit recovery of an unconfirmed native renewal", () => {
  it.each([[401,"Invalid refresh token"], [401,"refresh expired"], [403,"installation_revoked"], [503,"temporarily unavailable"]])(
    "does not infer authoritative revocation from %i %s and still blocks renewal replay", async (code, message) => {
      const original = { ...saved, expiresAt: now };
      const s = setup(original);
      s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available:true }))
        .mockResolvedValueOnce(response({error:message},code));
      expect(await s.live.prepare()).toMatchObject({ok:false});
      expect(s.vault.load()).toEqual({...original,rotationPending:true});
      s.fetch.mockResolvedValueOnce(response({ email })).mockResolvedValueOnce(response({ available:true }));
      expect(await s.live.status()).toMatchObject({available:false,enrolled:false,reason:"renewal-unknown",canRecover:true});
      s.fetch.mockResolvedValueOnce(response({ email }));
      expect(await s.live.prepare()).toMatchObject({ok:false,reason:"renewal-unknown"});
      expect(s.fetch.mock.calls.filter(([url])=>String(url).endsWith("/refresh"))).toHaveLength(1);
      expect(s.confirm).not.toHaveBeenCalled();
      expect(s.vault.clear).not.toHaveBeenCalled();
    }
  );

  it("shows native recovery consent, preserves old record until receipt and replaces it with no old-token replay", async () => {
    const original = { ...saved, expiresAt: now, rotationPending:true };
    const s = setup(original);
    const replacement = {...registration,installation_id:"recovery-fixture",refresh_token:"recovered-refresh-token-fixture"};
    let receipt!: (res:Response)=>void;
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}))
      .mockImplementationOnce(()=>new Promise(resolve=>{receipt=resolve;}));
    const decision=s.live.enroll();
    await vi.waitFor(()=>expect(s.fetch).toHaveBeenCalledTimes(3));
    expect(s.confirm).toHaveBeenCalledExactlyOnceWith(LIVE_RECOVERY_DISCLOSURE);
    expect(s.vault.load()).toEqual(original);
    expect(s.fetch.mock.calls.some(([url])=>String(url).endsWith("/refresh"))).toBe(false);
    receipt(response(replacement,201));
    expect(await decision).toEqual({ok:true});
    expect(s.vault.load()).toMatchObject({installationId:replacement.installation_id,refreshToken:replacement.refresh_token});
    expect(s.vault.load()).not.toHaveProperty("rotationPending");
    expect(s.vault.clear).not.toHaveBeenCalled();
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("refuses recovery after the signed-in account changes during consent", async () => {
    const original = { ...saved, expiresAt: now, rotationPending:true };
    const s = setup(original);
    s.confirm.mockImplementationOnce(async ()=>{
      s.auth.mockReturnValue({AIMAGIC_TOKEN:"new-synthetic-account-session",AIMAGIC_BASE_URL:origin});
      return true;
    });
    s.fetch.mockResolvedValueOnce(response({email})).mockResolvedValueOnce(response({available:true}));
    expect(await s.live.enroll()).toMatchObject({ok:false});
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.vault.load()).toEqual(original);
    expect(s.vault.save).not.toHaveBeenCalled();
  });
});
