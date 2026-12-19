import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Mode } from "../lib/modes.js";
import type { Task } from "../lib/tasks.js";

const m = vi.hoisted(() => ({
  slots: [] as any[],
  cursor: 0,
  effects: [] as (() => void)[],
  request: vi.fn(),
  workspace: undefined as (() => void) | undefined,
  io: undefined as any,
  intent: {} as any,
  types: new Set<string>(),
  preview: vi.fn(),
  scopes: 0,
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const useState = (init: unknown) => {
    const i = m.cursor++;
    if (!(i in m.slots)) m.slots[i] = typeof init === "function" ? init() : init;
    return [m.slots[i], (value: unknown) => { m.slots[i] = typeof value === "function" ? value(m.slots[i]) : value; }];
  };
  const useEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const i = m.cursor++;
    const prev = m.slots[i];
    if (deps && prev?.deps?.length === deps.length && deps.every((x, j) => Object.is(x, prev.deps[j]))) return;
    m.effects.push(() => { prev?.cleanup?.(); m.slots[i] = { deps, cleanup: fn() }; });
  };
  const useMemo = (fn: () => unknown, deps: unknown[]) => {
    const i = m.cursor++;
    const prev = m.slots[i];
    if (!prev || prev.deps?.length !== deps.length || !deps.every((x, j) => Object.is(x, prev.deps[j]))) {
      m.slots[i] = { deps, value: fn() };
    }
    return m.slots[i].value;
  };
  return {
    ...react, useState, useEffect, useLayoutEffect: () => {},
    useRef: (value: unknown) => { const i = m.cursor++; return m.slots[i] ??= { current: value }; },
    useMemo,
    useCallback: (fn: unknown, deps: unknown[]) => useMemo(() => fn, deps),
    useReducer: (fn: (state: unknown, action: unknown) => unknown, init: unknown) => {
      const [state, set] = useState(init);
      return [state, (action: unknown) => (set as (x: unknown) => void)((prev: unknown) => fn(prev, action))];
    },
  };
});
vi.mock("../hooks/useTransport.js", () => ({
  useTransport: () => transport,
  useEvent: (_ev: string, fn: () => void) => { m.workspace = fn; },
  useRequest: () => ({
    data: m.io, loading: false, unsupported: false, error: null,
    setData: (update: (p: any) => any) => { m.io = update(m.io); },
    reload: vi.fn(),
  }),
}));
vi.mock("../hooks/useSuggest.js", () => ({ useSuggest: () => ({ state: {}, onKeyDown: () => false }) }));
vi.mock("../hooks/useImageTray.js", () => ({ useImageTray: () => ({ items: [], isBusy() { return false; }, clear() {}, onDropFiles() { return false; } }) }));
vi.mock("../lib/sidebar/intents.js", () => ({ useIntents: () => m.intent, useDataRev: () => 0, bumpData() {}, intents: { takeComposerFocus: () => false } }));
vi.mock("../workbench/artifactFilter.js", () => ({ useArtifactTypes: () => [m.types, vi.fn()] }));
vi.mock("../workbench/usePageIntents.js", () => ({ flash() {}, useScrollIntent() {} }));
vi.mock("../lib/workbench/bus.js", () => ({ openPreview: m.preview, artifactScope: () => m.scopes, updateArtifactPath() {} }));

import { Composer, TaskDetail, TaskModeControl, type TasksStore } from "./TasksPage.js";
import { ArtifactsPage } from "./ArtifactsPage.js";
import { ProjectNotes, UserMemories } from "./MemoryPage.js";
import { useTasks, type TaskInbox } from "../hooks/useTasks.js";
const transport = { request: m.request, onEvent: () => () => {} } as any;
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
function deferred<T>() { let resolve!: (x: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function run<T>(fn: () => T, effects = true): T {
  m.cursor = 0;
  m.effects = [];
  const result = fn();
  if (effects) m.effects.forEach((f) => f());
  return result;
}
type Element = ReactElement<Record<string, any>>;
function all(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!isValidElement(node)) return [];
  const el = node as Element;
  return [el, ...all(el.props.children)];
}
function find(node: ReactNode, pred: (el: Element) => boolean): Element {
  const found = all(node).find(pred);
  expect(found).toBeDefined();
  return found!;
}
function contains(node: ReactNode, text: string): boolean {
  if (Array.isArray(node)) return node.some((item) => contains(item, text));
  if (isValidElement<{ children?: ReactNode }>(node)) return contains(node.props.children, text);
  return typeof node === "string" && node.includes(text);
}
const task = { id: "t", title: "Example", mode: "ask", status: "queued", todos: [] } as unknown as Task;
const inbox = { perms: [], plans: [], questions: [] } as unknown as TaskInbox;
const mode = "ask" as Mode;
beforeEach(() => { m.slots = []; m.effects = []; m.workspace = undefined; m.intent = {}; m.types = new Set(); m.io = undefined; m.scopes = 0; m.preview.mockClear(); m.request.mockReset(); });

it("CX34 enables the Start click with only a synthetic text attachment", async () => {
  const create = vi.fn(async () => ({ id: "fixture-task" }));
  const page = () => run(() => Composer({ store: { create } as unknown as TasksStore, onCreated() {}, running: 0, globalMode: mode }));
  const start = (p: ReactNode) => find(p, (el) => el.props.children === "Start");
  expect(start(page()).props.disabled).toBe(true);
  find(page(), (el) => el.props.type === "file").props.onChange({ target: { files: [{ name: "note.txt", type: "text/plain", size: 3, text: async () => "abc" }] } });
  await flush();
  const btn = start(page());
  expect(btn.props.disabled).toBe(false);
  btn.props.onClick();
  expect(create.mock.calls[0] as unknown[]).toEqual(expect.arrayContaining([expect.stringContaining("Attached file note.txt:")]));
});

it("CX35 cannot replace newer prompt text or cross a workspace event", async () => {
  const p = deferred<{ cwd: string }>();
  m.request.mockReturnValue(p.promise);
  const page = () => run(() => Composer({ store: {} as TasksStore, onCreated() {}, running: 0, globalMode: mode }));
  const drop = (ui: ReturnType<typeof page>) => ui.props.onDrop({ dataTransfer: { getData: () => "C:/fixture/note.txt" }, preventDefault() {} });
  const input = (ui: ReturnType<typeof page>) => find(ui, (el) => el.props.id === "task-prompt");
  let ui = page();
  input(ui).props.ref.current = { value: "", selectionStart: 0 };
  drop(ui);
  input(ui).props.ref.current.value = "newer";
  input(ui).props.onChange({ target: { value: "newer" } });
  p.resolve({ cwd: "C:/fixture" });
  await flush();
  ui = page();
  expect(input(ui).props.value).toBe("newer");
  const q = deferred<{ cwd: string }>();
  m.request.mockReturnValue(q.promise);
  drop(ui);
  m.workspace?.();
  q.resolve({ cwd: "C:/fixture" });
  await flush();
  expect(input(page()).props.value).toBe("newer");
});

it("CX36 records a failed task-log load and can retry the same task", async () => {
  m.request.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("Log offline")).mockResolvedValueOnce({ id: "t", title: "Task", status: "queued", steps: [], output: "" });
  const store = () => run(() => useTasks(transport));
  await store().loadDetail("t");
  expect(store().detailErrors.t).toContain("Log offline");
  const result = store();
  const hooks = m.slots;
  m.slots = [];
  const details = run(() => TaskDetail({ t: task, inbox, mode, store: result, onClose() {} }), false);
  expect(contains(details, "Could not load task steps")).toBe(true);
  expect(find(details, (el) => el.props.children === "Retry")).toBeDefined();
  m.slots = hooks;
  await store().loadDetail("t");
  expect(store().detailErrors.t).toBeUndefined();
  expect(store().detail.t?.loaded).toBe(true);
});

it("CX37 and CX38 report mode results and do not announce streamed tokens", async () => {
  const setter = vi.fn().mockResolvedValueOnce("Mode was not confirmed.").mockResolvedValueOnce(null);
  const component = () => run(() => TaskModeControl({ t: task, store: { setMode: setter } as unknown as TasksStore }));
  find(component(), (el) => !!el.props.onSet).props.onSet("allow-all");
  await flush();
  expect(contains(component(), "Mode was not confirmed.")).toBe(true);
  find(component(), (el) => !!el.props.onSet).props.onSet("allow-all");
  await flush();
  expect(contains(component(), "Permission mode changed")).toBe(true);
  m.slots = [];
  const detail = (output: string) => run(() => TaskDetail({
    t: { ...task, status: "running" }, inbox, mode, onClose() {},
    store: { detail: { t: { loaded: true, steps: [], output } }, detailErrors: {}, loadDetail: vi.fn() } as unknown as TasksStore,
  }), false);
  const announcement = (output: string) => find(detail(output), (el) => el.props.className === "sr-only" && el.props.role === "status").props.children;
  expect(announcement("one fragment")).toBe("Task output is available and may still be updating.");
  expect(announcement("one fragment then more")).toBe(announcement("one fragment"));
});

it("CX39 failed rename leaves a completed rename on another row alone", async () => {
  m.io = [{ path: "/a.txt", name: "a.txt" }, { path: "/b.txt", name: "b.txt" }];
  const slow = deferred<never>();
  m.request.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ok: true, path: "/c.txt", name: "c.txt" });
  const render = () => run(() => ArtifactsPage(), false);
  const row = (ui: ReactNode, path: string) => find(ui, (el) => el.props.a?.path === path);
  row(render(), "/a.txt").props.onRename("a-new.txt");
  row(render(), "/b.txt").props.onRename("c.txt");
  await flush();
  slow.reject(new Error("Could not rename"));
  await flush();
  expect(m.io.map((a: { name: string }) => a.name)).toEqual(["a.txt", "c.txt"]);
  expect(contains(render(), "Could not rename a.txt")).toBe(true);
});

it("CX40 shows the sidebar-selected file outside current filters in both views", () => {
  m.io = [{ path: "/a.pdf", name: "a.pdf" }, { path: "/b.png", name: "b.png" }];
  m.types = new Set(["pdf"]);
  m.intent = { artifact: { path: "/b.png", nonce: 1, preview: false }, selArtifact: "/b.png" };
  const page = () => run(() => ArtifactsPage(), false);
  const row = (ui: ReactNode) => find(ui, (el) => el.props.selected && el.props.a?.path === "/b.png");
  expect(row(page()).props.view).toBe("grid");
  find(page(), (el) => el.props["aria-label"] === "List view").props.onClick();
  expect(row(page()).props.view).toBeUndefined();
  expect(contains(page(), "outside the current filters")).toBe(true);
  expect(m.types.has("pdf")).toBe(true);
});

it("CX41 keeps independently confirmed memory changes when another request fails", async () => {
  const a = { id: "a", text: "first", createdAt: 1, source: "user" };
  const b = { id: "b", text: "second", createdAt: 2, source: "user" };
  m.io = { memories: [a, b] };
  const slow = deferred<never>();
  m.request.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ok: true, memory: { ...b, text: "kept" } });
  const ui = run(() => UserMemories(), false);
  const save = find(ui, (el) => el.props.onSave).props.onSave;
  const rejection = save(a, "not saved", []);
  expect(await save(b, "kept", [])).toBeNull();
  slow.reject(new Error("First failed"));
  expect(await rejection).toBe("First failed");
  expect(m.io.memories.map((x: { text: string }) => x.text)).toEqual(["first", "kept"]);
});

it("CX42 and CX43 preserve notes per path and share a same-frame save gate", async () => {
  let path = "/one/COATCARD.md", disk = "first";
  const pending = deferred<{ path: string; content: string; exists: true }>();
  m.request.mockImplementation((method: string) => method === "memory.get" ? Promise.resolve({ path, content: disk, exists: true }) : pending.promise);
  const page = () => run(() => ProjectNotes());
  const input = (ui: ReactNode) => find(ui, (el) => el.props["aria-label"] === "Project instructions");
  page(); await flush();
  input(page()).props.onChange({ target: { value: "retained draft" } });
  disk = "external edit";
  find(page(), (el) => el.props.label === "Refresh notes").props.onClick();
  page(); await flush();
  expect(input(page()).props.value).toBe("retained draft");
  expect(contains(page(), "changed on disk")).toBe(true);
  const atSave = page();
  find(atSave, (el) => el.props.children === "Save").props.onClick();
  input(atSave).props.onKeyDown({ ctrlKey: true, key: "s", preventDefault() {} });
  expect(m.request.mock.calls.filter((call) => call[0] === "memory.set")).toEqual([["memory.set", { content: "retained draft", expectedPath: "/one/COATCARD.md" }]]);
  path = "/two/COATCARD.md"; disk = "second";
  m.workspace?.();
  page(); await flush();
  expect(input(page()).props.value).toBe("second");
  pending.resolve({ path: "/one/COATCARD.md", content: "retained draft", exists: true });
  await flush();
  page(); await flush();
  expect(input(page()).props.value).toBe("second");
});
