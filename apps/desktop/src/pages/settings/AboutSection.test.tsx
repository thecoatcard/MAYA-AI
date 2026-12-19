import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { AboutSection } from "./OtherSections.js";

const m = vi.hoisted(() => ({i: 0, state: new Map<number, unknown>(), refs: new Map<number, {current:unknown}>(),
  check: vi.fn(), supported:true}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useRef: (initial: unknown) => { const i=m.i++; if (!m.refs.has(i)) m.refs.set(i,{current:initial}); return m.refs.get(i); },
  useState: (initial: unknown) => { const i=m.i++; if(!m.state.has(i)) m.state.set(i, initial); return [m.state.get(i),(v:unknown)=>m.state.set(i,v)]; },
  useLayoutEffect: () => {},
}));
vi.mock("../../workbench/useWorkbench.js", () => ({useWorkbench:()=> ({})}));
vi.mock("../../lib/auth.js", () => ({getAuthApi:()=> m.supported ? {checkBackendCompatibility:m.check} : null}));

const tree = () => { m.i=0; return AboutSection(); };
const text = () => renderToStaticMarkup(tree());
function button(node: any): any {
  if (Array.isArray(node)) return node.map(button).find(Boolean);
  if (!node || typeof node !== "object") return;
  if (node.type === "button" && node.props.children === "Check backend compatibility") return node;
  return button(node.props?.children);
}
const settle = async () => { for (let i=0; i<5; i++) await Promise.resolve(); };
beforeEach(() => { m.state.clear();m.refs.clear();m.check.mockReset();m.supported=true; });

it("opens About without contacting Backend; requires a click to show contract separately from app version", async () => {
  let resolve!: (value: unknown) => void;
  m.check.mockReturnValue(new Promise(done => {resolve=done;}));
  expect(text()).toContain("Installed app version");
  expect(text()).toContain("Not reported");
  expect(m.check).not.toHaveBeenCalled();
  button(tree()).props.onClick();
  button(tree()).props.onClick();
  expect(m.check).toHaveBeenCalledOnce();
  expect(text()).toContain("Checking");
  resolve({state:"recognized",version:1,nativeLiveEnrollment:true});
  await settle();
  expect(text()).toContain("Version 1 (recognized by this app)");
  expect(text()).toContain("does not check account availability");
});

it("reports incompatibility only from an explicitly reported incompatible version", async () => {
  m.check.mockResolvedValueOnce({state:"incompatible",version:2}).mockResolvedValueOnce({state:"not-reported"});
  button(tree()).props.onClick();
  await settle();
  expect(text()).toContain("Version 2 (not compatible with this app)");
  button(tree()).props.onClick();
  await settle();
  expect(text()).toContain("Not reported");
  expect(text()).not.toContain("not compatible");
  m.supported=false;
  expect(button(tree())).toBeUndefined();
});
