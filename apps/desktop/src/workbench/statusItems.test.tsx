import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSession } from "../lib/auth.js";
import { ModelItem } from "./statusItems.js";

const mock = vi.hoisted(() => ({
  bridge: true, state: undefined as unknown,
  effect: undefined as (() => () => void) | undefined,
  listener: undefined as ((event: string, data?: unknown) => void) | undefined,
  session: undefined as ((session: AuthSession) => void) | undefined,
  status: vi.fn(), request: vi.fn(), quota: vi.fn(),
  transport: {} as { onEvent: (fn: (name: string, data?: unknown) => void) => () => void; request: typeof vi.fn },
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: () => [mock.state, (value: unknown) => { mock.state = value; }],
  useEffect: (effect: () => () => void) => { mock.effect = effect; },
}));
vi.mock("../hooks/useTransport.js", () => ({ useTransport: () => mock.transport }));
vi.mock("./useWorkbench.js", () => ({ useWorkbench: () => ({}) }));
vi.mock("../lib/auth.js", async original => ({ ...await original<typeof import("../lib/auth.js")>(), getAuthApi: () => mock.bridge ? {
  status: mock.status, quota: mock.quota,
  onSessionChanged: (cb: (s: AuthSession) => void) => { mock.session = cb; return () => { mock.session = undefined; }; },
} : null }));

const snap = (email: string, remaining: number | null, override: Partial<AuthSession> = {}): AuthSession => ({
  authenticated: true, email, role: "user", plan: "free", baseUrl: "https://fixture.example.test",
  verification: "verified", sidecarSync: "ready",
  quota: { plan: "free", remaining, limit: 100, used_today: 1, reset_in_seconds: 90 }, ...override,
});
const label = () => ModelItem().props.label as string;
const flush = async () => { for (let i=0; i<8; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}
function connect() {
  expect(label()).toContain("checking");
  return mock.effect!();
}
beforeEach(() => {
  mock.bridge = true;
  mock.state = undefined;
  mock.session = undefined;
  mock.status.mockReset();
  mock.request.mockReset();
  mock.quota.mockReset();
  mock.transport = { request: mock.request, onEvent: (fn) => { mock.listener = fn; return () => { mock.listener = undefined; }; } };
});

describe("AiMagic toolbar account sample", () => {
  it("labels staff bypass without inventing measured usage and scopes finite quota to legacy requests", async () => {
    mock.status.mockResolvedValueOnce(snap("fixture@example.test", null, {
      role:"owner",quota:{ plan:"owner",used_today:0,remaining:null,limit:null,reset_in_seconds:null },
    }));
    const off=connect();
    await flush();
    expect(label()).toContain("no daily legacy request limit, usage not measured");
    mock.session?.(snap("fixture@example.test",0,{quota:{plan:"free",used_today:100,remaining:0,limit:100,reset_in_seconds:0,usage_measured:true}}));
    expect(label()).toContain("0/100 legacy requests left");
    off();
  });
  it("shows verified identity while quota is checking and ignores a held receipt after account change", async () => {
    const held = deferred<{ok:boolean; quota?:AuthSession["quota"]}>();
    mock.status.mockResolvedValueOnce(snap("a@example.test", null, {quota:null, quotaScope:"scope-A"}));
    mock.quota.mockReturnValueOnce(held.promise).mockResolvedValueOnce({ok:false});
    const off = connect();
    await flush();
    expect(label()).toContain("verified, checking quota");
    mock.session?.(snap("b@example.test", null, {quota:null, quotaScope:"scope-B"}));
    await flush();
    expect(label()).toContain("verified, quota unavailable");
    held.resolve({ok:true,quota:snap("a@example.test",81).quota});
    await flush();
    expect(label()).not.toContain("81/100");
    expect(mock.quota.mock.calls).toEqual([["scope-A"],["scope-B"]]);
    off();
  });
  it("drops late receipts across account swaps and on sign-out", async () => {
    const stale = deferred<AuthSession>();
    mock.status.mockResolvedValueOnce(snap("a@example.test", 47)).mockReturnValueOnce(stale.promise);
    const off = connect();
    await flush();
    expect(label()).toContain("47/100");
    mock.listener?.("chat.done", {usageObserved:true});
    expect(label()).not.toContain("47/100");
    await flush();
    mock.session?.(snap("b@example.test", 3));
    expect(label()).toContain("3/100");
    stale.resolve(snap("a@example.test", 47));
    await flush();
    expect(label()).toContain("3/100");
    mock.session?.(snap("b@example.test", 3, { authenticated: false, verification: "signed-out" }));
    expect(label()).toContain("sign in");
    expect(label()).not.toContain("3/100");
    expect(mock.quota).not.toHaveBeenCalled();
    off();
  });
  it("keeps only latest refresh, clears failed samples and distinguishes genuine zero", async () => {
    const late = deferred<AuthSession>();
    mock.status.mockReturnValueOnce(late.promise).mockResolvedValueOnce(snap("a@example.test", 0))
      .mockRejectedValueOnce(new Error("fixture offline"));
    const off = connect();
    await flush();
    mock.listener?.("connections.changed");
    await flush();
    expect(label()).toContain("0/100");
    late.resolve(snap("a@example.test", 52));
    await flush();
    expect(label()).toContain("0/100");
    mock.listener?.("chat.done", {usageObserved:true});
    await flush();
    expect(label()).toContain("unavailable");
    expect(label()).not.toContain("0/100");
    off();
  });
  it("distinguishes expired, unverified, missing quota and a replacement transport before effects", async () => {
    mock.status.mockResolvedValueOnce(snap("a@example.test", 8,{expired: true, authenticated: false}));
    const off = connect();
    await flush();
    expect(label()).toContain("session expired");
    mock.session?.(snap("a@example.test", 8, { verification: undefined }));
    expect(label()).toContain("configured, not verified");
    mock.session?.(snap("a@example.test", null));
    expect(label()).toContain("verified, quota unavailable");
    mock.session?.(snap("a@example.test", 7));
    expect(label()).toContain("7/100");
    mock.transport = { ...mock.transport };
    expect(label()).toContain("checking");
    expect(label()).not.toContain("7/100");
    off();
  });
  it("ignores slash and progress, coalesces observed settlements and extends a stale in-flight read once", async () => {
    const first = deferred<AuthSession>(), trailing = deferred<AuthSession>();
    mock.status.mockResolvedValueOnce(snap("a@example.test", 50)).mockReturnValueOnce(first.promise).mockReturnValueOnce(trailing.promise);
    const off = connect();
    await flush();
    mock.listener?.("chat.done", {command:true, usageObserved:true});
    mock.listener?.("chat.done", {outcome:"completed"});
    mock.listener?.("task.update", {task:{status:"done"}});
    mock.listener?.("task.step", {status:"running"});
    await flush();
    expect(mock.status).toHaveBeenCalledTimes(1);
    expect(label()).toContain("50/100");
    mock.listener?.("account.generation-settled", {source:"task"});
    mock.listener?.("chat.done", {usageObserved:true});
    await flush();
    expect(mock.status).toHaveBeenCalledTimes(2);
    mock.listener?.("account.generation-settled", {source:"task"});
    mock.listener?.("account.generation-settled", {source:"task"});
    first.resolve(snap("a@example.test", 48));
    await flush();
    expect(mock.status).toHaveBeenCalledTimes(3);
    expect(label()).not.toContain("48/100");
    trailing.resolve(snap("a@example.test", 46));
    await flush();
    expect(label()).toContain("46/100");
    off();
  });
  it("configuration alone is unverified without a Desktop bridge", async () => {
    mock.bridge = false;
    mock.request.mockResolvedValueOnce([{id:"aimagic", configured: true}]);
    const off = connect();
    await flush();
    expect(label()).toContain("configured, not verified");
    expect(mock.status).not.toHaveBeenCalled();
    off();
  });
});
