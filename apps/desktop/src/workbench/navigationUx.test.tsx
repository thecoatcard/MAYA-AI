import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  slots: [] as any[], index: 0, pending: [] as (() => void)[],
  app: {} as any, nav: {} as any, menu: vi.fn(),
  active: "chat", panel: { visible: true, maximized: false, active: undefined as string | undefined },
  tabs: [] as HTMLElement[],
}));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  function useState(initial: any) {
    const i = h.index++;
    if (!(i in h.slots)) h.slots[i] = typeof initial === "function" ? initial() : initial;
    return [h.slots[i], (v: any) => { h.slots[i] = typeof v === "function" ? v(h.slots[i]) : v; }];
  }
  const same = (a: unknown[] | undefined, b: unknown[] | undefined) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  function useMemo(fn: () => unknown, deps: unknown[]) {
    const i = h.index++;
    if (!same(h.slots[i]?.deps, deps)) h.slots[i] = { deps, value: fn() };
    return h.slots[i].value;
  }
  function useEffect(fn: () => unknown, deps?: unknown[]) {
    const i = h.index++;
    const previous = h.slots[i];
    if (!same(previous?.deps, deps)) h.pending.push(() => { previous?.cleanup?.(); h.slots[i] = { deps, cleanup: fn() }; });
  }
  return { ...real, useState, useEffect, useLayoutEffect: useEffect, useMemo,
    useCallback: (fn: unknown, deps: unknown[]) => useMemo(() => fn, deps),
    useRef: (value: unknown) => { const i = h.index++; return h.slots[i] ??= { current: value }; },
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useContext: () => h.nav,
  };
});
vi.mock("./appContext.js", () => ({ useApp: () => h.app }));
vi.mock("../lib/layout/useLayout.js", () => ({ useLayout: () => ({ activityBar: { active: h.active }, zones: { sideBar: { visible: true }, bottomPanel: h.panel, rightPanel: h.panel } }) }));
vi.mock("../lib/layout/store.js", () => ({ layoutStore: { getState: () => ({ activityBar: { active: h.active } }), setActive: (page: string) => { h.active = page; }, setZone: (_zone: string, update: object) => Object.assign(h.panel, update), toggleZone() {} } }));
vi.mock("./registry.js", () => ({ Slot: () => null, usePanelViews: () => [] }));
vi.mock("../components/ContextMenu.js", async (original) => ({
  ...await original<typeof import("../components/ContextMenu.js")>(),
  useContextMenu: () => ({ openAt: h.menu, openFromEvent: h.menu, element: null }),
}));
vi.mock("../ui/hooks/index.js", async (original) => ({
  ...await original<typeof import("../ui/hooks/index.js")>(),
  tabbablesIn: () => h.tabs,
  useIsoLayoutEffect: () => {},
}));

import { useWorkspace } from "../hooks/useWorkspace.js";
import type { Transport } from "../transport.js";
import { WorkbenchProvider, type WorkbenchApi } from "./useWorkbench.js";
import { ChatSideBar, WorkspaceMenu } from "./views/ChatSideBar.js";
import { SearchBox, VirtualList, mountedListTabKey } from "./views/parts.js";
import { Sash, type SashProps } from "./Sash.js";
import { ContextMenu } from "../components/ContextMenu.js";
import { PanelHost } from "./PanelHost.js";

type El = ReactElement<Record<string, any>>;
const asElement = (node: ReactNode) => node as El;
function each(node: ReactNode): El[] {
  if (Array.isArray(node)) return node.flatMap(each);
  if (!isValidElement(node)) return [];
  const e = asElement(node);
  return [e, ...each(e.props.children)];
}
const find = (node: ReactNode, p: (e: El) => boolean) => { const result = each(node).find(p); expect(result).toBeDefined(); return result!; };
function contains(node: ReactNode, test: string): boolean {
  if (Array.isArray(node)) return node.some((n) => contains(n, test));
  if (isValidElement(node)) return contains(asElement(node).props.children, test);
  return typeof node === "string" && node.includes(test);
}
const byText = (ui: ReactNode, part: string) => find(ui, (e) => e.type === "button" && contains(e.props.children, part));
function mount<T>(f: () => T, effects = true) {
  h.index = 0; h.pending = [];
  const result = f();
  if (effects) h.pending.forEach((fn) => fn());
  return result;
}
function deferred<T>() {
  let resolve!: (x: T) => void; let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const finish = async () => { for (let n = 0; n < 10; n++) await Promise.resolve(); };
class TestElement {
  isConnected = true;
  focus = vi.fn();
  dataset = { key: undefined as string | undefined };
  children = new Set<unknown>();
  contains = (node: unknown) => this.children.has(node);
  closest = vi.fn<() => TestElement | null>(() => null);
  getBoundingClientRect = () => ({ left: 4, bottom: 26 });
}
let mockDocument: any;
let fakeWindow: any;
let frames: (() => void)[];
const flushFrames = () => frames.splice(0).forEach((fn) => fn());
beforeEach(() => {
  h.slots = []; h.pending = []; h.active = "chat"; h.menu.mockReset(); h.tabs = [];
  h.panel = { visible: true, maximized: false, active: undefined };
  h.app = { ws: { sessions: [], historyState: "ready", backend: "ready", workspace: { cwd: "C:/fixture", name: "fixture", recent: [] }, refreshSessions: vi.fn() }, chat: { reset: vi.fn(), notice: vi.fn(), sessionId: null }, taskStore: { tasks: [] }, taskInbox: { counts: {} } };
  h.nav = { page: "chat", readConversationRevision: () => 0 };
  const body = new TestElement();
  fakeWindow = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  mockDocument = { body, activeElement: body, querySelector: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() };
  frames = [];
  vi.stubGlobal("document", mockDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("Element", TestElement);
  vi.stubGlobal("HTMLElement", TestElement);
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("CCUI-01/02 show picker and Explorer errors without closing the menu; cancel is silent", async () => {
  const close = vi.fn(); const onPick = vi.fn().mockResolvedValue(true);
  fakeWindow.coatcard = { pickFolder: vi.fn().mockRejectedValueOnce(new Error("picker")).mockResolvedValueOnce(null), openPath: vi.fn().mockRejectedValue(new Error("Explorer")) };
  const render = () => mount(() => WorkspaceMenu({ workspace: h.app.ws.workspace, readRevision: () => 0, onClose: close, onPick }));
  byText(render(), "Open another folder").props.onClick();
  await finish();
  expect(contains(render(), "Could not open the folder picker")).toBe(true);
  byText(render(), "Open another folder").props.onClick();
  await finish();
  expect(contains(render(), "Could not open the folder picker")).toBe(false);
  expect(onPick).not.toHaveBeenCalled();
  byText(render(), "Reveal in file explorer").props.onClick();
  await finish();
  expect(contains(render(), "Could not reveal this folder")).toBe(true);
  expect(close).not.toHaveBeenCalled();
});

it("CCUI-03 distinguishes failed startup history from a confirmed empty list", async () => {
  const req = vi.fn((method) => method === "workspace.get" ? Promise.resolve(h.app.ws.workspace) : Promise.reject(new Error("unavailable")));
  const tp = { request: req, onEvent: () => () => {} } as unknown as Transport;
  const workspace = () => mount(() => useWorkspace(tp));
  workspace(); await finish();
  expect(workspace().historyState).toBe("unavailable");
  const failed = workspace();
  req.mockResolvedValueOnce([]);
  failed.refreshSessions(); await finish();
  const ready = workspace();
  expect(ready.historyState).toBe("ready");
  expect(ready.sessions).toEqual([]);
  h.slots = [];
  h.app.ws = failed;
  const sidebar = () => mount(() => ChatSideBar(), false);
  expect(contains(sidebar(), "Conversation history is unavailable")).toBe(true);
  expect(contains(sidebar(), "No conversations yet")).toBe(false);
  h.app.ws = ready;
  expect(contains(sidebar(), "No conversations yet")).toBe(true);
});

it("CCUI-04/05 separates title editing from row activation and retains rejected title", async () => {
  h.app.ws.sessions = [{ id: "s", title: "Original", updatedAt: Date.now() }];
  const renameSession = vi.fn().mockResolvedValue("Could not rename: fixture");
  h.nav.renameSession = renameSession;
  const sidebar = () => mount(() => ChatSideBar(), false);
  const list = () => find(sidebar(), (e) => e.type === VirtualList).props;
  let props = list();
  props.onRowKey({ key: "F2" }, props.rows[1]);
  props = list();
  let editor = asElement(props.renderRow(props.rows[1]));
  expect("data-stop" in editor.props).toBe(true);
  editor.props.onChange({ target: { value: "Kept draft" } });
  props = list();
  editor = asElement(props.renderRow(props.rows[1]));
  editor.props.onKeyDown({ key: "Enter", preventDefault() {}, stopPropagation() {} });
  await finish();
  props = list();
  expect(asElement(props.renderRow(props.rows[1])).props.value).toBe("Kept draft");
  expect(contains(sidebar(), "Could not rename: fixture")).toBe(true);
  expect(renameSession).toHaveBeenCalledExactlyOnceWith("s", "Kept draft");
});

it("CCUI-07 exposes failed New chat and preserves the old draft scope", async () => {
  h.app.tp = { request: vi.fn().mockRejectedValue(new Error("fixture refused")) };
  const render = () => asElement(mount(() => WorkbenchProvider({ children: null }))).props.value as WorkbenchApi;
  const initial = render();
  initial.newConversation();
  await finish();
  const after = render();
  expect(after.conversationNavigationError).toContain("Could not start a conversation");
  expect(after.draftScope).toBe(initial.draftScope);
  expect(h.app.chat.reset).not.toHaveBeenCalled();
});

it("CCUI-34 retains the B1 fence: a held folder RPC does not reset a newer conversation", async () => {
  const delayed = deferred<unknown>();
  h.app.ws.changeWorkspace = vi.fn().mockReturnValue(delayed.promise);
  h.app.tp = { request: vi.fn().mockResolvedValue({ id: "new-thread" }) };
  const render = () => asElement(mount(() => WorkbenchProvider({ children: null }))).props.value as WorkbenchApi;
  const initial = render();
  const change = initial.pickWorkspace("C:/another");
  await finish();
  expect(h.app.ws.changeWorkspace).toHaveBeenCalledExactlyOnceWith("C:/another");
  initial.newConversation();
  delayed.resolve({ cwd: "C:/another" });
  await change;
  await finish();
  expect(h.app.chat.reset).toHaveBeenCalledExactlyOnceWith([], "new-thread");
  expect(render().conversationSwitching).toBe(false);
});

it("CCUI-09/10 keeps a mounted Tab target and counts options only", () => {
  const rows = [{ key: "header", header: true }, { key: "a" }, { key: "b" }];
  const ui = mount(() => VirtualList({ rows, viewId: "fixture", label: "Fixture list", renderRow: (r) => r.key }), false);
  expect(each(ui).filter((e) => e.props.role === "option").map((e) => [e.props["aria-posinset"], e.props["aria-setsize"], e.props.tabIndex])).toEqual([[1, 2, 0], [2, 2, -1]]);
  expect(mountedListTabKey([{ row: rows[0]!, index: 0 }, { row: { key: "visible" }, index: 260 }], "selected-unmounted", 260)).toBe("visible");
});

it("CCUI-11 returns focus to search before removing the Clear button", () => {
  const onChange = vi.fn(); const focus = vi.fn();
  const ui = asElement(SearchBox({ value: "filter", onChange, label: "Fixture search" }));
  find(ui, (e) => e.props["aria-label"] === "Clear search").props.onClick({ currentTarget: { parentElement: { querySelector: () => ({ focus }) } } });
  expect(focus).toHaveBeenCalledOnce();
  expect(onChange).toHaveBeenCalledExactlyOnceWith("");
});

it("CCUI-21 does not run arrow, reset, or toggle actions on a disabled divider", () => {
  const onResize = vi.fn(); const onToggle = vi.fn(); const onReset = vi.fn();
  const p: SashProps = { orientation: "vertical", side: 1, label: "Divider", value: 150, min: 100, max: 300, disabled: true,
    getSize: () => 150, onDrag() {}, onDragEnd() {}, onResize, onToggle, onReset };
  const ui = asElement(mount(() => Sash(p), false));
  for (const key of ["ArrowRight", "Home", "Enter"]) ui.props.onKeyDown({ key, preventDefault() {} });
  ui.props.onDoubleClick();
  expect(ui.props.tabIndex).toBe(-1);
  expect(onResize).not.toHaveBeenCalled();
  expect(onToggle).not.toHaveBeenCalled();
  expect(onReset).not.toHaveBeenCalled();
});

it("CCUI-22 shifts Tab from the context-menu opener to the adjacent control, not the portal", () => {
  const opener = new TestElement(); const after = new TestElement(); const before = new TestElement(); const menu = new TestElement(); const portalItem = new TestElement();
  menu.children.add(portalItem);
  h.tabs = [before, opener, after, portalItem] as unknown as HTMLElement[];
  const close = vi.fn();
  const seed = asElement(ContextMenu({ onClose: close, state: { x: 0, y: 0, items: [], returnFocus: opener as unknown as HTMLElement, keyboard: true } }));
  const body = asElement(mount(() => (seed.type as (p: object) => ReactNode)(seed.props), false));
  const surface = find(body, (e) => e.props.role === "menu");
  surface.props.ref.current = menu;
  surface.props.onKeyDown({ key: "Tab", preventDefault() {}, stopPropagation() {} });
  expect(after.focus).toHaveBeenCalledOnce();
  surface.props.onKeyDown({ key: "Tab", shiftKey: true, preventDefault() {}, stopPropagation() {} });
  expect(before.focus).toHaveBeenCalledOnce();
  expect(opener.focus).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(2);
});

it("CCUI-33 rolls Today to Yesterday on a local midnight without history changes", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 14, 23, 59, 59, 500));
  h.app.ws.sessions = [{ id: "old", title: "Midnight test", updatedAt: Date.now() }];
  const row = () => find(mount(() => ChatSideBar()), (e) => e.type === VirtualList).props.rows[0];
  expect(row().label).toBe("Today");
  vi.advanceTimersByTime(530);
  expect(row().label).toBe("Yesterday");
});

it("CCUI-35 opens the row menu containing Copy title with Shift+F10", () => {
  h.app.ws.sessions = [{ id: "s", title: "Keyboard title", updatedAt: Date.now() }];
  const list = find(mount(() => ChatSideBar(), false), (e) => e.type === VirtualList).props;
  const target = new TestElement(); target.closest.mockReturnValue(target);
  expect(list.onRowKey({ key: "F10", shiftKey: true, target }, list.rows[1])).toBe(true);
  expect(h.menu).toHaveBeenCalledWith(20, 22, expect.arrayContaining([expect.objectContaining({ label: "Copy title" })]), true);
});

it("CCUI-41 moves focus from a closed panel to the editor without overriding another control", () => {
  const root = new TestElement(); const closeButton = new TestElement(); const editor = new TestElement(); const other = new TestElement();
  root.children.add(closeButton);
  mockDocument.querySelector.mockReturnValue(editor);
  const render = () => asElement(mount(() => PanelHost({ zone: "bottomPanel", title: "Panel" })));
  let panel = render();
  panel.props.ref.current = root;
  mockDocument.activeElement = closeButton;
  find(panel, (e) => e.props["aria-label"] === "Close Panel").props.onClick();
  render();
  mockDocument.activeElement = mockDocument.body;
  flushFrames();
  expect(editor.focus).toHaveBeenCalledOnce();
  h.panel.visible = true;
  panel = render();
  mockDocument.activeElement = closeButton;
  find(panel, (e) => e.props["aria-label"] === "Close Panel").props.onClick();
  render();
  mockDocument.activeElement = other;
  flushFrames();
  expect(editor.focus).toHaveBeenCalledOnce();
});

it("CCSET-20 keeps Settings open until the working folder switch is confirmed", async () => {
  h.active = "settings";
  const waiting = deferred<unknown>();
  h.app.ws.changeWorkspace = vi.fn().mockRejectedValueOnce(new Error("fixture refused")).mockReturnValueOnce(waiting.promise);
  const render = () => asElement(mount(() => WorkbenchProvider({ children: null }))).props.value as WorkbenchApi;
  await expect(render().pickWorkspace("fixture-wrong", { navigateOnSuccess: true })).resolves.toBe(false);
  expect(h.active).toBe("settings");
  expect(h.app.chat.reset).not.toHaveBeenCalled();
  const next = render().pickWorkspace("fixture-right", { navigateOnSuccess: true });
  await finish();
  expect(h.active).toBe("settings");
  waiting.resolve({ cwd: "fixture-right" });
  await expect(next).resolves.toBe(true);
  expect(h.active).toBe("chat");
  expect(h.app.chat.reset).toHaveBeenCalledOnce();
});
