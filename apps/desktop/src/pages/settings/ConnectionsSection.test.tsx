import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { ConnectionsSection, LiveVoiceSection } from "./ConnectionsSection.js";

const fixture = vi.hoisted(() => ({
  slot: 0, bridge: true, list: true,
  state: new Map<number, unknown>(),
  logout: vi.fn(), status: vi.fn(), requestOtp: vi.fn(), verifyOtp: vi.fn(), quota: vi.fn(), sec: vi.fn(), request: vi.fn(), liveStatus: vi.fn(), liveEnroll: vi.fn(), save: vi.fn(),
  refs: new Map<number, {current: unknown}>(), refSlot: 0,
  effects: [] as (() => unknown)[], nodes: [] as {type: unknown; props: any}[],
  event: undefined as ((s: any) => void) | undefined,
  reload: vi.fn(),
  click: undefined as (() => void) | undefined,
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useRef: (initial: unknown) => {
    const slot = fixture.refSlot++;
    if (!fixture.refs.has(slot)) fixture.refs.set(slot, { current: initial });
    return fixture.refs.get(slot);
  },
  useEffect: (fn: () => unknown) => { fixture.effects.push(fn); },
  useState: (initial: unknown) => {
    const slot = fixture.slot++;
    if (!fixture.state.has(slot)) fixture.state.set(slot, typeof initial === "function" ? initial() : initial);
    return [fixture.state.get(slot), (next: unknown) => fixture.state.set(slot, typeof next === "function" ? next(fixture.state.get(slot)) : next)];
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  return {
    ...runtime,
    jsx: (...args: Parameters<typeof runtime.jsx>) => {
      const [type, props] = args;
      fixture.nodes.push({type, props});
      const button = props as { children?: unknown; onClick?: () => void };
      if (type === "button" && button.children === "Log out") fixture.click = button.onClick;
      return runtime.jsx(...args);
    },
  };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  return {
    ...runtime,
    jsxDEV: (...args: Parameters<typeof runtime.jsxDEV>) => {
      const [type, props] = args;
      fixture.nodes.push({type, props});
      const button = props as { children?: unknown; onClick?: () => void };
      if (type === "button" && button.children === "Log out") fixture.click = button.onClick;
      return runtime.jsxDEV(...args);
    },
  };
});
vi.mock("../../hooks/useTransport.js", () => ({
  useTransport: () => ({request: fixture.request}),
  useEvent: () => {},
  useRequest: () => ({ data: fixture.list ? [{id:"aimagic", name:"AiMagic", configured:true, detail:"a-long-fixture-connection-detail"}] : undefined, reload: fixture.reload }),
}));
vi.mock("../../lib/auth.js", async (original) => ({
  ...await original<typeof import("../../lib/auth.js")>(),
  getAuthApi: () => ({ logout: fixture.logout, status: fixture.status, requestOtp: fixture.requestOtp, verifyOtp: fixture.verifyOtp, quota: fixture.quota, liveStatus: fixture.bridge ? fixture.liveStatus : undefined, liveEnroll: fixture.bridge ? fixture.liveEnroll : undefined, onSessionChanged: (fn: (s: unknown) => void) => { fixture.event = fn; return () => {fixture.event = undefined;}; } }),
}));
vi.mock("../../lib/secrets.js", async (original) => ({
  ...await original<typeof import("../../lib/secrets.js")>(),
  getSecretsApi: () => ({status: fixture.sec, set: fixture.save}),
}));
vi.mock("./ComposioSection.js", () => ({ ComposioSection: () => null }));

const render = (view = ConnectionsSection) => {
  fixture.slot = 0; fixture.refSlot = 0; fixture.effects = []; fixture.nodes = [];
  return renderToStaticMarkup(createElement(view));
};

const signedIn = {authenticated:true, verification:"verified", email:"fixture@example.test", baseUrl:"https://fixture.example.test", quota:null};
const settle = async () => { for(let i=0;i<8;i++) await Promise.resolve(); };
const mount = async (view = ConnectionsSection) => { render(view); fixture.effects.forEach(fn => fn()); await settle(); return render(view); };
const node = (fn: (n: {type: unknown; props: any}) => boolean) => fixture.nodes.find(fn)?.props;
const click = (label: string) => node(n=>n.type==="button" && n.props.children===label).onClick();
const submit = () => node(n=>n.type==="form" && !n.props["aria-label"]).onSubmit({preventDefault(){}});
beforeEach(() => {
  fixture.bridge = true; fixture.list = true;
  fixture.state.clear(); fixture.refs.clear(); fixture.event = undefined; fixture.reload.mockClear(); fixture.click = undefined;
  fixture.status.mockReset().mockResolvedValue({authenticated:false, verification:"signed-out", quota:null});
  fixture.sec.mockReset().mockResolvedValue({available:true, services:{}});
  fixture.liveStatus.mockReset().mockResolvedValue({available:false,enrolled:false}); fixture.liveEnroll.mockReset(); fixture.save.mockReset();
  fixture.requestOtp.mockReset(); fixture.verifyOtp.mockReset(); fixture.request.mockReset(); fixture.quota.mockReset();
});

it("shows a recoverable error and retains the session when logout fails", async () => {
  fixture.logout.mockResolvedValue({ ok: false, error: "Could not finish signing out on this device. Try again." });
  fixture.status.mockResolvedValue(signedIn);
  expect(await mount()).toContain("fixture@example.test");
  expect(fixture.click).toBeTypeOf("function");
  fixture.click!();
  await Promise.resolve();
  const markup = render();
  expect(markup).toContain("Could not finish signing out on this device. Try again.");
  expect(markup).toContain("fixture@example.test");
  expect(markup).not.toContain("Signed out.");
  expect(fixture.reload).not.toHaveBeenCalled();
});

it("ignores an old status read, checks once despite email edits, and separates configured from authenticated", async () => {
  let resolve!: (value: unknown)=>void;
  fixture.status.mockImplementationOnce(() => new Promise(r => {resolve=r;}));
  render(); fixture.effects.forEach(fn=>fn());
  expect(render()).not.toContain("Signed in as");
  fixture.event?.(signedIn);
  resolve({authenticated:false, verification:"signed-out",quota:null}); await settle();
  expect(render()).toContain("Signed in as");
  expect(fixture.status).toHaveBeenCalledOnce();
});

it("announces failed storage and session checks and restores the controls on retry", async () => {
  fixture.sec.mockRejectedValueOnce(new Error("offline"));
  fixture.status.mockRejectedValueOnce(new Error("offline"));
  expect(await mount()).toContain("Sign-in status could not be verified");
  expect(render()).not.toContain("Signed in as");
  expect(render()).toContain("Retry secure storage");
  click("Retry secure storage"); await settle();
  expect(render()).toContain("Advanced model overrides");
  expect(render()).toContain("overflow-wrap:anywhere");
});

it("keeps OTP scope pinned, handles thrown operations and provides one-time-code metadata", async () => {
  fixture.requestOtp.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ok:true});
  fixture.verifyOtp.mockRejectedValueOnce(new Error("offline"));
  await mount();
  node(n=>n.props.id==="am-email").onChange({target:{value:"issued@example.test"}});
  render(); submit(); await settle();
  expect(render()).toContain("Could not confirm the code request");
  submit(); await settle();
  expect(render()).toContain('autoComplete="one-time-code"');
  expect(node(n=>n.props.id==="am-email").disabled).toBe(true);
  node(n=>n.props.id==="am-otp").onChange({target:{value:"a1234567"}});
  render(); submit(); await settle();
  expect(fixture.verifyOtp).toHaveBeenCalledWith({email:"issued@example.test",otp:"123456"});
  expect(render()).toContain("Could not confirm sign-in");
  click("Change email");
  expect(render()).not.toContain("6-digit code");
  expect(fixture.status).toHaveBeenCalledOnce();
});

it("marks last-known quota stale and scopes connection test outcomes to the current session", async () => {
  fixture.status.mockResolvedValue({...signedIn,quotaScope:"scope-A",quota:{plan:"free",used_today:0,limit:10,remaining:10,reset_in_seconds:0}});
  fixture.quota.mockRejectedValue(new Error("offline"));
  fixture.request.mockResolvedValueOnce({ok:false,code:"TIMEOUT",message:"not displayed"});
  await mount();
  node(n=>n.type==="button" && n.props.className==="btn quiet small").onClick();
  await settle(); expect(render()).toContain("Showing last known quota");
  click("Test"); await settle();
  expect(render()).toContain("Connection timed out");
  expect(render()).not.toContain("not displayed");
  fixture.event?.({...signedIn,email:"other@example.test"});
  expect(render()).not.toContain("Showing last known quota");
  expect(render()).not.toContain("Connection timed out");
});

it("shows quota checking without blocking a verified account and drops a previous account's late quota", async () => {
  let finish!: (value:unknown)=>void;
  fixture.status.mockResolvedValue({...signedIn,quotaScope:"scope-A"});
  fixture.quota.mockReturnValueOnce(new Promise(done=>{finish=done;})).mockResolvedValueOnce({ok:false});
  await mount();
  node(n=>n.type==="button" && n.props.className==="btn quiet small").onClick();
  expect(render()).toContain("Checking quota.");
  expect(render()).toContain("fixture@example.test");
  fixture.event?.({...signedIn,email:"other@example.test",quotaScope:"scope-B"});
  render();
  node(n=>n.type==="button" && n.props.className==="btn quiet small").onClick();
  await settle();
  expect(render()).toContain("Quota unavailable.");
  finish({ok:true,quota:{plan:"previous-fixture-plan",used_today:3,limit:10,remaining:7,reset_in_seconds:0}});
  await settle();
  const result = render();
  expect(result).toContain("other@example.test");
  expect(result).not.toContain("previous-fixture-plan");
  expect(fixture.quota.mock.calls).toEqual([["scope-A"],["scope-B"]]);
});
it("discards old voice state after account change and shows safe storage guidance", async () => {
  let complete!: (value: unknown)=>void;
  fixture.status.mockResolvedValue(signedIn);
  fixture.liveStatus.mockReturnValueOnce(new Promise(resolve=>{complete=resolve;}))
    .mockResolvedValueOnce({available:false,enrolled:false,reason:"storage",error:"raw native diagnostic"});
  await mount();
  click("Check Live Voice setup");
  expect(fixture.liveStatus).toHaveBeenCalledOnce();
  fixture.event?.({...signedIn,email:"other@example.test"});
  render(); click("Check Live Voice setup"); await settle();
  complete({available:true,enrolled:true}); await settle();
  expect(render()).toContain("Restore your system");
  expect(render()).not.toContain("is enrolled");
  expect(render()).not.toContain("raw native diagnostic");
});

it("exposes a revoked recovery button only on relevant status, and never enrolls automatically", async () => {
  fixture.status.mockResolvedValue(signedIn);
  fixture.liveStatus.mockResolvedValue({available:true,enrolled:false,reason:"revoked"});
  fixture.liveEnroll.mockResolvedValue({ok:false,cancelled:true});
  await mount(); click("Check Live Voice setup"); await settle();
  expect(render()).toContain("Review and re-enroll Live Voice");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
  click("Review and re-enroll Live Voice");
  await settle();
  expect(fixture.liveEnroll).toHaveBeenCalledOnce();
});

it("does not validate or write obsolete Live overrides when saving models", async () => {
  fixture.sec.mockResolvedValue({available:true,services:{aimagic:{models:[],liveModels:["!obsolete invalid model!!"],decisionModel:null}}});
  fixture.save.mockResolvedValue({ok:true});
  await mount(); fixture.effects.at(-1)?.();
  render();
  node(n=>n.props.id==="am-models").onChange({target:{value:"fixture-model"}});
  expect(render()).toContain("The gateway chooses the Live Voice model separately");
  node(n=>n.type==="form" && n.props["aria-label"]==="AiMagic models").onSubmit({preventDefault(){}});
  await settle();
  expect(fixture.save).toHaveBeenCalledExactlyOnceWith({service:"aimagic",fields:{models:["fixture-model"],decisionModel:null}});
});

it("shows the hosted preflight blocker instead of enabling enrollment when the server says no", async () => {
  fixture.status.mockResolvedValue(signedIn);
  fixture.liveStatus.mockResolvedValue({available:false,enrolled:false,reason:"gateway-unavailable"});
  await mount();
  click("Check Live Voice setup");
  await settle();
  expect(render()).toContain("AiMagic Backend is not allowing Live Voice for this account");
  expect(render()).not.toContain(">Enable Live Voice<");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
});

it("always shows the standalone setup status even without Marketplace or connection-list data", async () => {
  fixture.list = false;
  let release!: (value: unknown) => void;
  fixture.status.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
  expect(render(LiveVoiceSection)).toContain("Checking your AiMagic sign-in before checking Live Voice.");
  fixture.effects.forEach(fn=>fn());
  release({authenticated:false,verification:"signed-out",quota:null}); await settle();
  const signedOut = render(LiveVoiceSection);
  expect(signedOut).toContain("Sign in to AiMagic before enabling Live Voice");
  expect(signedOut).not.toContain(">Enable Live Voice<");
  expect(signedOut).toMatch(/<button[^>]*disabled[^>]*>Check Live Voice setup/);
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
});

it("explains a missing native bridge, rather than omitting the setting", async () => {
  fixture.bridge=false; fixture.list=false;
  fixture.status.mockResolvedValue(signedIn);
  expect(await mount(LiveVoiceSection)).toContain("requires the Coatcard desktop app with its native voice bridge");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
});

it("keeps setup visible without allowing enrollment after an offline session check", async () => {
  fixture.list=false;
  fixture.status.mockRejectedValue(new Error("offline fixture"));
  const markup=await mount(LiveVoiceSection);
  expect(markup).toContain("Your AiMagic session could not be verified");
  expect(markup).toContain("Retry session status");
  expect(markup).toMatch(/<button[^>]*disabled[^>]*>Check Live Voice setup/);
  expect(markup).not.toContain(">Enable Live Voice<");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
});

it("offers explicit recovery for unknown renewal without labeling it revoked or enrolling automatically", async () => {
  fixture.status.mockResolvedValue(signedIn);
  fixture.liveStatus.mockResolvedValue({available:false,enrolled:false,reason:"renewal-unknown",canRecover:true});
  fixture.liveEnroll.mockResolvedValue({ok:false,cancelled:true});
  await mount(LiveVoiceSection);
  click("Check Live Voice setup"); await settle();
  expect(render(LiveVoiceSection)).toContain("Review Live Voice recovery");
  expect(render(LiveVoiceSection)).not.toContain("This device was revoked");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
  click("Review Live Voice recovery"); await settle();
  expect(fixture.liveEnroll).toHaveBeenCalledOnce();
  expect(render(LiveVoiceSection)).not.toContain("This device is enrolled for AiMagic Live");
});

it.each([
  ["storage-unreadable", false, "saved Live Voice enrollment could not be read"],
  ["renewal-needed", true, "Start Live Voice to check and renew it"],
] as const)("explains %s without a registration button or automatic enrollment", async (reason,enrolled,copy) => {
  fixture.status.mockResolvedValue(signedIn);
  fixture.liveStatus.mockResolvedValue({available:false,enrolled,reason});
  await mount(LiveVoiceSection);
  click("Check Live Voice setup"); await settle();
  const markup = render(LiveVoiceSection);
  expect(markup).toContain(copy);
  expect(markup).not.toContain(">Enable Live Voice<");
  expect(fixture.liveEnroll).not.toHaveBeenCalled();
});
it.each([undefined,false])("does not display unlimited staff quota's placeholder zero as measured usage (%s)", async measured => {
  fixture.status.mockResolvedValue({...signedIn,role:"admin",quota:{
    plan:"admin",used_today:0,limit:null,remaining:null,reset_in_seconds:null,usage_measured:measured,
  }});
  const markup=await mount();
  expect(markup).toContain("No daily request limit. Usage not measured.");
  expect(markup).not.toContain("Legacy requests: <strong>0</strong>");
  expect(markup).toContain("Native Live Voice has separate limits");
});

it.each([
  [null,null],
  [0,"Reset due at last check"],
  [3659,"At last check: reset in 1h 59s"],
  [86400,"At last check: reset in 24h"],
])("preserves real zero usage and only displays an actual reset sample (TTL %s)", async (ttl,copy) => {
  fixture.status.mockResolvedValue({...signedIn,quota:{
    plan:"free",used_today:0,limit:12,remaining:12,reset_in_seconds:ttl,usage_measured:true,
  }});
  const markup=await mount();
  expect(markup).toContain("Legacy requests: <strong>0</strong>");
  expect(markup).toContain("text and Speak requests");
  if (copy) expect(markup).toContain(copy);
  else expect(markup).not.toContain("reset in");
});

it("does not advertise an old ambiguous full-day TTL without authoritative quota metadata", async () => {
  fixture.status.mockResolvedValue({...signedIn,quota:{
    plan:"free",used_today:0,limit:12,remaining:12,reset_in_seconds:86400,
  }});
  const markup=await mount();
  expect(markup).toContain("Legacy requests: <strong>0</strong>");
  expect(markup).not.toContain("reset in");
});
