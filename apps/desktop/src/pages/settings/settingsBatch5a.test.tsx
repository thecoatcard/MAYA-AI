import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ComposioSection } from "./ComposioSection.js";
import { UpdatesSection } from "./UpdatesSection.js";
import { GeneralSection } from "./GeneralSection.js";
import { SettingsPage } from "../SettingsPage.js";

const h = vi.hoisted(() => ({ cursor: 0, cells: new Map<number, unknown>(), effects: [] as (() => unknown)[], request: vi.fn(), section: 'connections' }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (fn: () => unknown) => { h.effects.push(fn); },
  useContext: () => null,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useId: () => "synthetic-marketplace-id",
  useMemo: (fn: () => unknown) => { const slot = h.cursor++; if (!h.cells.has(slot)) h.cells.set(slot, fn()); return h.cells.get(slot); },
  useRef: (initial: unknown) => {
    const slot = h.cursor++;
    if (!h.cells.has(slot)) h.cells.set(slot, { current: initial });
    return h.cells.get(slot);
  },
  useState: (initial: unknown) => {
    const slot = h.cursor++;
    if (!h.cells.has(slot)) h.cells.set(slot, typeof initial === "function" ? initial() : initial);
    return [h.cells.get(slot), (next: unknown) => h.cells.set(slot, typeof next === "function" ? next(h.cells.get(slot)) : next)];
  },
}));
vi.mock("../../lib/sidebar/intents.js", () => ({ intents: {setSettingsSection(){}}, useIntents: () => ({ settingsSection: h.section }) }));
vi.mock("../../hooks/useTransport.js", () => ({ useTransport: () => ({ request: h.request }) }));
vi.mock("../../hooks/useMotion.js", () => ({ useMotionPref: () => "full" }));
vi.mock("../../workbench/appContext.js", () => ({ MarketplaceContext: {}, useApp: () => ({ ws: {} }) }));
vi.mock("../../workbench/useWorkbench.js", () => ({ useWorkbench: () => ({}) }));
vi.mock("../../components/StartupGuide.js", () => ({ useOpenStartupGuide: () => () => {} }));
vi.mock("../../lib/workbench/prefs.js", () => ({ prefsStore: {set(){}}, usePrefs: () => ({startPage: "last"}) }));
vi.mock("./ui.js", () => ({ Group: (p: any) => createElement("div", {}, p.children), Row: (p: any) => createElement("div", {}, p.children), Segmented: () => null, Toggle: () => null }));

function tree(component: () => ReactElement) { h.cursor = 0; h.effects = []; return component(); }
function find(node: any, accept: (node: any) => boolean): any {
  if (Array.isArray(node)) return node.map(child => find(child, accept)).find(Boolean);
  if (!node || typeof node !== "object") return;
  if (accept(node)) return node;
  return find(node.props?.children, accept);
}
const text = (component: () => ReactElement) => renderToStaticMarkup(tree(component));
const settle = async () => { for(let i=0;i<18;i++) await Promise.resolve(); };
afterEach(() => { h.section = 'connections'; h.cells.clear(); h.request.mockReset(); vi.unstubAllGlobals(); });

it("clears previous Marketplace action scope on a failed new search and exposes named manual authorization", async () => {
  vi.stubGlobal("window", { open: vi.fn(() => null), setInterval: vi.fn(), clearInterval: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  h.request.mockImplementation(async (method, fields) => {
    if (method === "composio.toolkits" && fields.search) throw new Error("offline fixture");
    if (method === "composio.toolkits") return { items: [{slug:"fake-tool",name:"Fixture App",connected:false,isNoAuth:false,connectionState:"disconnected"}], cursor:"old-page" };
    if (method === "composio.connect") return { redirectUrl:"https://example.test/authorize" };
    return [];
  });
  tree(ComposioSection); h.effects.forEach(fn => fn()); await settle();
  expect(text(ComposioSection)).toContain('aria-label="Connect Fixture App"');
  const group = find(tree(ComposioSection), n => typeof n.props?.onConnect === "function" && n.props.items?.some((app: {slug: string}) => app.slug === "fake-tool"));
  expect(group.props.busy).toBe(false);
  group.props.onConnect("fake-tool"); await settle();
  const authorizing = text(ComposioSection);
  expect(authorizing).toContain("Open authorization for Fixture App");
  expect(authorizing).toContain("check for confirmation for up to five minutes.");
  expect(h.request.mock.calls.some(([method]) => method === "composio.toolkit-status")).toBe(false);
  const app = tree(ComposioSection);
  find(app,n=>n.type==="input").props.onChange({target:{value:"new"}});
  find(tree(ComposioSection),n=>n.type==="form").props.onSubmit({preventDefault(){}});
  await settle();
  const view = text(ComposioSection);
  expect(view).toContain("offline fixture");
  expect(view).not.toContain("Connect Fixture App");
  expect(view).not.toContain("Load more");
});

it("CA05 Marketplace offers a status check and prevents another POST if the authorization receipt is lost", async () => {
  vi.stubGlobal("window", { open: vi.fn(), setInterval: vi.fn(), clearInterval: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  h.request.mockImplementation(async (method) => {
    if (method === "composio.toolkits") return { items: [{slug:"gmail",name:"Gmail",connected:false,isNoAuth:false,connectionState:"disconnected"}], cursor:null };
    if (method === "composio.connect") throw new Error("synthetic lost receipt");
    if (method === "composio.toolkit-status") return { status: "connected" };
    return [];
  });
  tree(ComposioSection); h.effects.forEach(fn => fn()); await settle();
  const group = () => find(tree(ComposioSection), n => typeof n.props?.onConnect === "function" && n.props.items?.some((app: {slug: string}) => app.slug === "gmail"));
  group().props.onConnect("gmail");
  await settle();
  expect(text(ComposioSection)).toContain("Could not confirm whether authorization started");
  expect(group().props.blocked.has("gmail")).toBe(true);
  group().props.onConnect("gmail");
  await settle();
  find(tree(ComposioSection), n => n.type === "button" && n.props["aria-label"] === "Check connection for Gmail").props.onClick();
  await settle();
  expect(text(ComposioSection)).toContain("Connection confirmed.");
  expect(h.request.mock.calls.filter(([method]) => method === "composio.connect")).toHaveLength(1);
  expect(h.request.mock.calls.filter(([method]) => method === "composio.toolkit-status")).toHaveLength(1);
});

it("CA07 and CA21 send the reviewed marker only and refresh an already-disconnected receipt", async () => {
  const confirm = vi.fn(() => true);
  vi.stubGlobal("window", { confirm, setInterval: vi.fn(), clearInterval: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const disconnectMarker = "a".repeat(64);
  const item = { slug: "gmail", name: "Gmail", connected: true, isNoAuth: false, connectionState: "connected", disconnectMarker };
  const legacy = { slug: "github", name: "GitHub", connected: true, isNoAuth: false };
  let removed = false;
  h.request.mockImplementation(async (method) => {
    if (method === "composio.toolkits") return { items: removed ? [legacy] : [legacy, item], cursor: null };
    if (method === "composio.disconnect") { removed = true; return { outcome: "already-disconnected" }; }
    return [];
  });
  tree(ComposioSection); h.effects.forEach(fn => fn()); await settle();
  const view = text(ComposioSection);
  expect(view).toContain('aria-label="Disconnect Gmail"');
  expect(view).not.toContain('aria-label="Disconnect GitHub"');
  const group = find(tree(ComposioSection), n => typeof n.props?.onDisconnect === "function" && n.props.items?.some((app: {slug: string}) => app.slug === "gmail"));
  group.props.onDisconnect({ ...item, disconnectMarker: "b".repeat(64) });
  await settle();
  expect(h.request.mock.calls.some(([method]) => method === "composio.disconnect")).toBe(false);
  group.props.onDisconnect(item);
  await settle();
  expect(h.request.mock.calls.filter(([method]) => method === "composio.disconnect")).toEqual([["composio.disconnect", { toolkit: "gmail", disconnectMarker }]]);
  expect(h.request.mock.calls.filter(([method]) => method === "composio.toolkits")).toHaveLength(2);
  expect(text(ComposioSection)).toContain("This connection was already disconnected.");
});

it("renders pending, unknown and no-auth without offering authorization or disconnect", async () => {
  vi.stubGlobal("window", { setInterval: vi.fn(), clearInterval: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  h.request.mockImplementation(async (method) => method === "composio.toolkits" ? { items:[
    {slug:"gmail",name:"Gmail",connected:false,isNoAuth:false,connectionState:"pending"},
    {slug:"notion",name:"Notion",connected:false,isNoAuth:false},
    {slug:"news",name:"News",connected:false,isNoAuth:true,connectionState:"no-auth"},
    {slug:"github",name:"GitHub",connected:false,isNoAuth:false,connectionState:"disconnected"},
  ] } : []);
  tree(ComposioSection); h.effects.forEach(fn => fn()); await settle();
  const view = text(ComposioSection);
  expect(view).toContain("Authorization pending");
  expect(view).toContain("Connection status unavailable");
  expect(view).toContain("No account required");
  expect(view).toContain('aria-label="Connect GitHub"');
  expect(view).not.toMatch(/aria-label="(?:Connect|Disconnect) (?:Gmail|Notion|News)"/);
  const group = find(tree(ComposioSection), n => n.props.items?.some((app: {slug: string}) => app.slug === "gmail"));
  group.props.onConnect("gmail"); await settle();
  expect(h.request.mock.calls.some(([method]) => method === "composio.connect" || method === "composio.disconnect")).toBe(false);
});

it("distinguishes pending installed updates, rejected check and indeterminate progress", async () => {
  let event: ((s: unknown) => void) | undefined;
  let finish: ((s: unknown) => void) | undefined;
  const check = vi.fn().mockRejectedValue(new Error("fixture check failure"));
  vi.stubGlobal("window", {coatcard:{updates:{
    get: () => new Promise(resolve => {finish=resolve;}),
    onStatus: (fn: (s: unknown) => void) => {event=fn;return () => {};},
    check
  }}});
  expect(text(UpdatesSection)).toContain("Loading update status");
  h.effects[0]!();
  finish!({state:"idle",version:"1.0"}); await settle();
  find(tree(UpdatesSection),n=>n.type==="button" && n.props.children==="Check for updates").props.onClick();
  await settle();
  expect(text(UpdatesSection)).toContain("Could not check for updates. Try again.");
  event!({state:"downloading",version:"1.0"});
  const progress = find(tree(UpdatesSection),n=>n.type==="progress");
  expect(progress.props.value).toBeUndefined();
});

it("keeps only the in-memory model draft across Settings sections", () => {
  const slot = find(tree(SettingsPage),n=>n.props?.modelDraft).props.modelDraft;
  slot.current.models = 'fixture-model';
  h.section = 'appearance';
  expect(find(tree(SettingsPage),n=>n.props?.modelDraft)).toBeUndefined();
  h.section = 'connections';
  expect(find(tree(SettingsPage),n=>n.props?.modelDraft).props.modelDraft.current.models).toBe('fixture-model');
});

it("updates OS motion explanation when the media query changes", () => {
  let onChange: (() => void) | undefined;
  const media = { matches:false, addEventListener: (_: string, cb: () => void) => {onChange=cb;}, removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => media);
  expect(text(GeneralSection)).toContain("no motion preference");
  const cleanup = h.effects[0]!() as () => void;
  media.matches=true; onChange!();
  expect(text(GeneralSection)).toContain("currently asks for reduced motion");
  cleanup();
  expect(media.removeEventListener).toHaveBeenCalledOnce();
});
