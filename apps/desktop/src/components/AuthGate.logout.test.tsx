import { afterEach, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthGate } from "./AuthGate.js";

const fake = vi.hoisted(() => ({
  cells: new Map<number, unknown>(), i:0, effects:[] as (()=>unknown)[],
  status:vi.fn(), onSession:undefined as ((s:any)=>void)|undefined,
  onRemote:undefined as ((s:string)=>void)|undefined,
  dropRemote:vi.fn(),
}));
vi.mock("react", async original=>({
  ...await original<typeof import("react")>(),
  useState: (value:unknown) => {
    const i=fake.i++;
    if(!fake.cells.has(i)) fake.cells.set(i,value);
    return [fake.cells.get(i),(v:unknown)=>fake.cells.set(i,typeof v==="function" ? v(fake.cells.get(i)) : v)];
  },
  useRef: (value:unknown) => {
    const i=fake.i++;
    if(!fake.cells.has(i)) fake.cells.set(i,{current:value});
    return fake.cells.get(i);
  },
  useEffect:(f:()=>unknown)=>{fake.effects.push(f);},
}));
vi.mock("../lib/auth.js",()=>({getAuthApi:()=>({
  status:fake.status,
  onSessionChanged:(fn:(s:any)=>void)=>{fake.onSession=fn;return ()=>{};},
  onRemoteLogoutWarning:(fn:(s:string)=>void)=>{fake.onRemote=fn;return fake.dropRemote;},
})}));
const signedOut={authenticated:false,verification:"signed-out",quota:null};
const signedIn={authenticated:true,verification:"verified",email:"fixture@example.test",quota:null,baseUrl:"https://example.test"};
const render = () => {
  fake.i=0; fake.effects=[];
  return renderToStaticMarkup(AuthGate({children:createElement("main",{},"Workspace ready")} as {children:ReactElement}));
};
const settle=async()=>{for(let n=0;n<8;n++) await Promise.resolve();};
afterEach(()=>{fake.cells.clear();fake.dropRemote.mockClear();vi.useRealTimers();});

it("shows only the sanitized unconfirmed remote logout notice for a bounded time on the signed-out gate",async()=>{
  vi.useFakeTimers();
  fake.status.mockResolvedValue(signedOut);
  render();
  const cleanups=fake.effects.map(f=>f());
  await settle();
  expect(render()).not.toContain("Server sign-out could not be confirmed");
  fake.onRemote?.("raw remote payload");
  expect(render()).not.toContain("raw remote payload");
  expect(render()).not.toContain("Server sign-out could not be confirmed");
  fake.onRemote?.("unconfirmed");
  expect(render()).toContain("Signed out on this device. Server sign-out could not be confirmed.");
  await vi.advanceTimersByTimeAsync(15_001);
  expect(render()).not.toContain("Server sign-out could not be confirmed");
  fake.onRemote?.("unconfirmed");
  fake.onSession?.(signedIn);
  expect(render()).toContain("Workspace ready");
  fake.onSession?.(signedOut);
  expect(render()).not.toContain("Server sign-out could not be confirmed");
  cleanups.forEach(cleanup=>{if(typeof cleanup==="function") cleanup();});
  expect(fake.dropRemote).toHaveBeenCalledOnce();
});

it("opens the workspace after profile verification with no quota result", async () => {
  fake.status.mockResolvedValue({...signedIn,quotaScope:"mock-bound-key"});
  expect(render()).toContain("Restoring AiMagic session");
  const cleanups=fake.effects.map(f=>f());
  await settle();
  expect(render()).toContain("Workspace ready");
  cleanups.forEach(cleanup=>{if(typeof cleanup==="function") cleanup();});
});

it.each([
  ["superseded","A newer AiMagic sign-in replaced this session"],
  ["expired","Your AiMagic session expired"],
  ["account-unavailable","Check your account access"],
])("renders truthful initial recovery for %s", async (reason,copy) => {
  fake.status.mockResolvedValue({...signedOut,sessionReason:reason});
  render();
  const cleanups=fake.effects.map(f=>f());
  await settle();
  expect(render()).toContain(copy);
  expect(render()).not.toContain("Workspace ready");
  cleanups.forEach(cleanup=>{if(typeof cleanup==="function") cleanup();});
});
