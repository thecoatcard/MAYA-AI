import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  hooks: [] as any[], i: 0, fx: [] as (() => void)[],
  handlers: new Set<(event: string, data: any) => void>(),
  request: vi.fn(), note: vi.fn(), copy: vi.fn(),
  resize: undefined as (() => void) | undefined,
  suggestion: vi.fn(() => false),
}));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  function useState(init: unknown) {
    const i = state.i++;
    if (!(i in state.hooks)) state.hooks[i] = typeof init === "function" ? init() : init;
    return [state.hooks[i], (value: unknown) => { state.hooks[i] = typeof value === "function" ? value(state.hooks[i]) : value; }];
  }
  const same = (a: unknown[] | undefined, b: unknown[] | undefined) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const useMemo = (fn: () => unknown, deps: unknown[]) => {
    const i = state.i++;
    if (!same(state.hooks[i]?.deps, deps)) state.hooks[i] = { deps, value: fn() };
    return state.hooks[i].value;
  };
  const useEffect = (fn: () => unknown, deps?: unknown[]) => {
    const i = state.i++;
    const prev = state.hooks[i];
    if (!same(prev?.deps, deps)) state.fx.push(() => { prev?.cleanup?.(); state.hooks[i] = { deps, cleanup: fn() }; });
  };
  return { ...real, useState, useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(), useId: () => `mock-id-${state.i++}`, useEffect, useLayoutEffect: useEffect, useMemo, useCallback: (fn: unknown, deps: unknown[]) => useMemo(() => fn, deps),
    useRef: (value: unknown) => { const i = state.i++; return state.hooks[i] ??= { current: value }; },
    useReducer: (fn: (s: unknown, a: unknown) => unknown, init: unknown) => { const [v, set] = useState(init); return [v, (a: unknown) => (set as (x: unknown) => void)((p: unknown) => fn(p, a))]; },
  };
});
vi.mock("../lib/clipboard.js", () => ({ copyText: state.copy }));
vi.mock("../lib/speech.js", () => ({ stopSpeaking() {} }));
vi.mock("../hooks/useFilePilotRecovery.js", () => ({ useFilePilotRecovery: () => null }));
vi.mock("../lib/workbench/notify.js", () => ({ notify: { push: state.note } }));
vi.mock("../hooks/useTransport.js", () => ({ useTransport: () => transport, useEvent() {} }));
vi.mock("../hooks/useSuggest.js", () => ({ useSuggest: () => ({ state: {}, onKeyDown: state.suggestion }) }));
vi.mock("../workbench/useWorkbench.js", () => ({ useWorkbench: () => ({ draftScope: "test", conversationSwitching: false, sideBarShown: true }) }));
vi.mock("./ModeBar.js", () => ({ ModeBar: () => null, ModePill: () => null, usePanelAvailable: () => false }));
vi.mock("../hooks/useMotion.js", () => ({ useEnter() {}, useMotionPref: () => "off", useCollapse: () => ({ mounted: false }), usePresence: () => ({ mounted: false }) }));

import { useChat, restoreChatMessage } from "../hooks/useChat.js";
import { RpcError, type Transport } from "../transport.js";
import { useTaskInbox } from "../hooks/useTasks.js";
import { useWorkspace } from "../hooks/useWorkspace.js";
import { composeAttachments } from "../lib/conversationDraft.js";
import { splitAttachments } from "../lib/message.js";
import { Composer } from "./Composer.js";
import { JobRow } from "./JobsList.js";
import { ChatView } from "./ChatView.js";
import { activityRefreshNotice, mergeActivity } from "../pages/ActivityPage.js";
import { Composer as TaskComposer, type TasksStore } from "../pages/TasksPage.js";
import { ComposioConnectCard } from "./ComposioConnectCard.js";
import { MessageList } from "./MessageList.js";
import { QuestionCard, questionAttentionElsewhere } from "./QuestionCard.js";
import { PlanCard } from "./PlanCard.js";
import { CodeBlock } from "./CodeBlock.js";
import { watchRetryCountdown } from "./ErrorCard.js";
import { onLinkClick, MarkdownTable, parseBlocks } from "../lib/markdown.js";
import { saveImageToFolder, SentImages } from "./Images.js";

const transport = { request: state.request, onEvent: (handler: (event: string, data: any) => void) => { state.handlers.add(handler); return () => state.handlers.delete(handler); } } as unknown as Transport;
const emit = (event: string, data: unknown) => { for (const handler of state.handlers) handler(event, data); };
const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
const lease = () => { let finish!: (data: any) => void; let reject!: (e: Error) => void; const promise = new Promise((a, b) => { finish = a; reject = b; }); return { finish, reject, promise }; };
function mount<T>(f: () => T, effects = true) {
  state.i = 0; state.fx = [];
  const result = f();
  if (effects) state.fx.forEach((x) => x());
  return result;
}
type El = ReactElement<Record<string, any>>;
const el = (n: ReactNode) => n as El;
function all(n: ReactNode): El[] {
  if (Array.isArray(n)) return n.flatMap(all);
  if (!isValidElement(n)) return [];
  const e = el(n); return [e, ...all(e.props.children)];
}
const find = (n: ReactNode, match: (e: El) => boolean) => { const found = all(n).find(match); expect(found).toBeDefined(); return found!; };
function has(n: ReactNode, text: string): boolean {
  if (Array.isArray(n)) return n.some((item) => has(item, text));
  if (isValidElement(n)) return has(el(n).props.children, text);
  return typeof n === "string" && n.includes(text);
}
const chat = () => mount(() => useChat(transport));
const threadQuestion = { id: "q1", question: "Which fixture?", options: [{ label: "One" }, { label: "Two" }], allowFreeText: true };
const picture = { id: "pic", name: "fixture.png", mime: "image/png", bytes: 4, dataBase64: "dGVzdA==" };
let documentMock: any;
beforeEach(() => {
  state.hooks = []; state.fx = []; state.handlers.clear(); state.request.mockReset(); state.note.mockReset(); state.suggestion.mockClear(); state.resize = undefined;
  const body = {};
  documentMock = { body, activeElement: body };
  vi.stubGlobal("document", documentMock);
  vi.stubGlobal("window", {});
});
afterEach(() => vi.unstubAllGlobals());

it("CCUI-15 preserves native backward Tab even when suggestions would swallow it", () => {
  state.suggestion.mockReturnValueOnce(true);
  const ui = mount(() => Composer({ value: "draft", onChange() {}, busy: false, voiceOn: false, voiceLive: false, voiceMicActive: false, voiceStatus: "", onToggleVoice() {}, muted: false, onToggleMute() {}, onSend() {}, async onRunTask() { return false; }, onAbort() {}, onNotice() {} }), false);
  const preventDefault = vi.fn();
  find(ui, (e) => e.type === "textarea").props.onKeyDown({ key: "Tab", shiftKey: true, nativeEvent: {}, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(state.suggestion).not.toHaveBeenCalled();
  state.suggestion.mockReset().mockReturnValue(false);
});

it("keeps the composer draft until Run as task acknowledges that exact revision", async () => {
  const first = lease(), second = lease(), third = lease();
  const run = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
  const change = vi.fn();
  const render = (value: string) => mount(() => Composer({ value, onChange: change, busy: false, voiceOn: false, voiceLive: false, voiceMicActive: false, voiceStatus: "", onToggleVoice() {}, muted: false, onToggleMute() {}, onSend() {}, onRunTask: run, onAbort() {}, onNotice() {} }), false);
  const button = (ui: ReactNode) => find(ui, e => e.props["aria-label"] === "Run as task");
  const ui = render("original");
  find(ui, e => e.type === "textarea").props.ref.current = { value: "original" };
  button(ui).props.onClick();
  button(ui).props.onClick();
  expect(run).toHaveBeenCalledOnce();
  first.finish(false);
  await flush();
  expect(change).not.toHaveBeenCalled();
  button(render("original")).props.onClick();
  render("new input");
  second.finish(true);
  await flush();
  expect(change).not.toHaveBeenCalled();
  button(render("new input")).props.onClick();
  third.finish(true);
  await flush();
  expect(change).toHaveBeenCalledExactlyOnceWith("");
});

it("does not start a task until a picked attachment is staged", async () => {
  const file = lease();
  const create = vi.fn(async () => ({ error: "Synthetic no dispatch" }));
  const render = () => mount(() => TaskComposer({ store: { create } as unknown as TasksStore, onCreated() {}, running: 0, globalMode: "auto-edit" }), false);
  const ui = render();
  find(ui, e => e.type === "textarea").props.onChange({ target: { value: "Describe the file" } });
  const ready = render();
  const start = find(ready, e => e.type === "button" && e.props.children === "Start");
  find(ready, e => e.props.type === "file").props.onChange({ target: { files: [{ type: "text/plain", name: "test.txt", size: 4, text: () => file.promise }] } });
  start.props.onClick();
  expect(create).not.toHaveBeenCalled();
  expect(find(render(), e => e.type === "button" && e.props.children === "Preparing attachments...").props.disabled).toBe(true);
  file.finish("body");
  await flush();
  find(render(), e => e.type === "button" && e.props.children === "Start").props.onClick();
  expect(create.mock.calls).toHaveLength(1);
  expect(create).toHaveBeenCalledWith(expect.stringContaining("body"), "", true, expect.any(Object));
  await flush();
});

it("keeps a newer Tasks draft when an earlier create finishes", async () => {
  const response = lease();
  const create = vi.fn(() => response.promise);
  const onCreated = vi.fn();
  const render = () => mount(() => TaskComposer({ store: { create } as unknown as TasksStore, onCreated, running: 0, globalMode: "auto-edit" }), false);
  const change = (ui: ReactNode, value: string) => find(ui, e => e.type === "textarea").props.onChange({ target: { value } });
  change(render(), "First request");
  const ready = render();
  const start = find(ready, e => e.type === "button" && e.props.children === "Start");
  start.props.onClick();
  start.props.onClick();
  expect(create).toHaveBeenCalledOnce();
  change(render(), "Next request");
  render();
  response.finish({ id: "task-1" });
  await flush();
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("task-1");
  expect(find(render(), e => e.type === "textarea").props.value).toBe("Next request");
});

it("CCUI-16 arrows select one radio without auto-submitting and keep one Tab stop", () => {
  const answer = vi.fn();
  const entry = { status: "pending" as const, req: { ...threadQuestion, allowFreeText: false } as any };
  const seed = el(QuestionCard({ entry, onAnswer: answer }));
  const render = () => el(mount(() => (seed.type as (props: object) => ReactNode)(seed.props), false));
  const radios = (ui: ReactNode) => all(ui).filter((e) => e.props.role === "radio");
  const first = { tagName: "BUTTON", classList: { contains: () => true }, focus: vi.fn() };
  const second = { ...first, focus: vi.fn() };
  const ui = render();
  ui.props.ref.current = { querySelectorAll: () => [first, second] };
  expect(radios(ui).map((r) => r.props.tabIndex)).toEqual([0, -1]);
  ui.props.onKeyDown({ key: "ArrowRight", target: first, preventDefault() {}, nativeEvent: {} });
  expect(second.focus).toHaveBeenCalledOnce();
  expect(radios(render()).map((r) => [r.props.tabIndex, r.props["aria-checked"]])).toEqual([[-1, false], [0, true]]);
  expect(answer).not.toHaveBeenCalled();
});

it("CCUI-17/18 leaves existing focus and reading position alone when a question or plan arrives", () => {
  documentMock.activeElement = { id: "earlier-link" };
  const root = { contains: () => false, closest: () => ({ scrollHeight: 900, clientHeight: 600, scrollTop: 0 }) };
  expect(questionAttentionElsewhere(root as any)).toBe(true);
  documentMock.activeElement = documentMock.body;
  expect(questionAttentionElsewhere(root as any)).toBe(true);
  documentMock.activeElement = { id: "composer" };
  const plan = { req: { id: "p1", plan: "Review a fixture" }, status: "pending" } as any;
  let ui = el(mount(() => PlanCard({ entry: plan, onReply() {} }), false));
  const focus = vi.fn();
  ui.props.ref.current = { focus };
  ui = el(mount(() => PlanCard({ entry: plan, onReply() {} })));
  expect(focus).not.toHaveBeenCalled();
  expect(has(mount(() => PlanCard({ entry: plan, onReply() {} })), "A plan is ready")).toBe(true);
});

it("CCUI-20 refuses regeneration when the original image cannot be proven safe to replay", async () => {
  state.request.mockResolvedValue({ ok: true });
  const sent = chat().send("Question about the fixture", { images: [picture] });
  expect(await sent).toBe(true);
  emit("chat.done", {});
  const ready = chat();
  const message = ready.items.find((m) => m.kind === "msg" && m.role === "user");
  expect(message).toMatchObject({ images: [{ name: picture.name }] });
  if (message?.kind !== "msg") throw new Error("Missing confirmed message");
  ready.regenerate(message);
  expect(state.request).toHaveBeenCalledTimes(1);
  expect(chat().items.at(-1)).toMatchObject({ text: expect.stringContaining("Reattach") });
});

it("CCUI-25 never leaves a rejected send as a submitted bubble", async () => {
  const receipt = lease();
  state.request.mockReturnValueOnce(receipt.promise);
  const send = chat().send("synthetic draft");
  const started = chat();
  expect(started.items[0]).toMatchObject({ pending: true, text: "synthetic draft" });
  receipt.reject(new Error("Synthetic delivery refusal"));
  expect(await send).toBe(false);
  const ended = chat();
  expect(ended.items.some((m) => m.kind === "msg")).toBe(false);
  expect(ended.items.at(-1)).toMatchObject({ text: expect.stringContaining("Your draft was kept") });
});

it("accepts an independent connection check while busy, targets Stop and keeps the primary reply active", async () => {
  state.request.mockResolvedValue({ ok: true });
  await chat().send("Fetch my last 10 emails");
  emit("turn.start", { turnId: "mail" });
  expect(await chat().send("Send a new email")).toBe(false);
  expect(await chat().send("Is my Notion connected?")).toBe(true);
  emit("turn.start", { turnId: "check" });
  chat().abort();
  expect(state.request).toHaveBeenLastCalledWith("chat.abort", { turnId: "check" });
  emit("chat.done", { turnId: "check", outcome: "cancelled" });
  expect(chat()).toMatchObject({ busy: true, stopping: false });
  emit("text", { turnId: "mail", text: "Original reply" });
  emit("chat.done", { turnId: "mail", outcome: "completed" });
  expect(chat().busy).toBe(false);
  expect(chat().items.at(-1)).toMatchObject({ turnId: "mail", text: "Original reply" });
});

it("CCUI-26 waits for actual chat.done instead of treating a stop acknowledgment as completion", async () => {
  state.request.mockResolvedValue({ ok: true });
  await chat().send("fixture");
  const running = chat();
  running.abort();
  await flush();
  expect(chat()).toMatchObject({ busy: true, stopping: true });
  expect(state.request).toHaveBeenLastCalledWith("chat.abort");
  emit("chat.done", {});
  expect(chat()).toMatchObject({ busy: false, stopping: false });
});

it("failed tracked turns stop their checklist and pending decisions without counting incomplete work", async () => {
  state.request.mockResolvedValue({ ok: true });
  await chat().send("fixture");
  emit("turn.start", { turnId: "owned", sessionId: "session-one" });
  emit("todos", { turnId: "owned", todos: [{ content: "Step one", status: "completed" }, { content: "Step two", status: "in_progress" }] });
  emit("question.request", { ...threadQuestion, turnId: "owned" });
  emit("plan.request", { id: "p", plan: "Ready?", turnId: "owned" });
  emit("permission.request", { id: "perm", risk: "read", tool: "fixture", args: {}, turnId: "owned" });
  expect(chat().todoActivity).toBe("active");
  emit("chat.done", { turnId: "different", outcome: "cancelled", sessionId: "old-session" });
  expect(chat()).toMatchObject({ busy: true, todoActivity: "active" });
  emit("error", { turnId: "owned", kind: "tool", title: "Couldn't prepare a tool call", message: "The AI returned an invalid tool request." });
  emit("turn.end", { turnId: "owned", outcome: "failed" });
  emit("chat.done", { turnId: "owned", outcome: "failed", sessionId: "session-one" });
  const after = chat();
  expect(after).toMatchObject({ busy: false, todoActivity: "failed", perms: [] });
  expect(after.todos.map((item) => item.status)).toEqual(["completed", "in_progress"]);
  expect(after.pendingQuestion).toBeUndefined();
  expect(after.pendingPlan).toBeUndefined();
  expect(after.turns.owned).toMatchObject({ done: true, outcome: "failed" });
  after.reset([], "session-one", "Reload", after.todos);
  const reopened = chat();
  expect(reopened.todoActivity).toBe("inactive");
  expect(reopened.todos).toEqual(after.todos);
});

it("CCUI-27 keeps permission visible until receipt and never retries a failed decision automatically", async () => {
  const bad = lease();
  state.request.mockReturnValueOnce(bad.promise);
  chat();
  const permission = { id: "p", tool: "fixture", risk: "read", args: {} };
  emit("permission.request", permission);
  chat().reply(permission, "deny");
  chat().reply(permission, "deny");
  expect(state.request).toHaveBeenCalledTimes(1);
  expect(chat().permissionDelivery.p).toBe("sending");
  bad.reject(new Error("fixture unavailable")); await flush();
  expect(chat().perms).toEqual([permission]);
  expect(chat().permissionDelivery.p).toBe("uncertain");
  state.request.mockResolvedValueOnce({ ok: true });
  chat().reply(permission, "deny"); await flush();
  expect(chat().perms).toEqual([]);
});

it("keeps task permission visible on rejection and blocks replay when receipt is uncertain", async () => {
  const inbox = () => mount(() => useTaskInbox(transport));
  inbox();
  const p = { id: "p-task", taskId: "task-1", tool: "fixture", risk: "read", args: {} };
  emit("permission.request", p);
  state.request.mockRejectedValueOnce(new RpcError("never sent", "not_sent"));
  inbox().replyPerm(p, "deny"); await flush();
  expect(inbox().perms).toEqual([p]);
  expect(inbox().permissionDelivery?.[p.id]).toBe("not-sent");
  state.request.mockRejectedValueOnce(new RpcError("receipt lost", "delivery_unknown"));
  inbox().replyPerm(p, "deny"); await flush();
  inbox().replyPerm(p, "deny"); await flush();
  expect(inbox().perms).toEqual([p]);
  expect(inbox().permissionDelivery?.[p.id]).toBe("uncertain");
  expect(state.request).toHaveBeenCalledTimes(2);
  emit("permission.cancel", { id: p.id });
  expect(inbox().perms).toEqual([]);
});

it("ignores a stale workspace failure after a newer health response", async () => {
  const prior = lease(), latest = lease();
  state.request.mockReturnValueOnce(prior.promise).mockResolvedValueOnce([]).mockReturnValueOnce(latest.promise);
  const ws = () => mount(() => useWorkspace(transport));
  const first = ws();
  void first.refreshWorkspace();
  latest.finish({ cwd: "C:/fixture", name: "Fixture" }); await flush();
  expect(ws().backend).toBe("ready");
  prior.reject(new RpcError("stale timeout", "timeout")); await flush();
  expect(ws().backend).toBe("ready");
  expect(ws().workspace?.cwd).toBe("C:/fixture");
});

it("labels stale Activity results after a failed refresh, not during loading", () => {
  expect(activityRefreshNotice(true, false, true)).toContain("last available results");
  expect(activityRefreshNotice(true, true, true)).toBeNull();
  expect(activityRefreshNotice(false, false, true)).toBeNull();
  expect(activityRefreshNotice(true, false, false)).toBeNull();
});

it("does not let an older Activity snapshot erase a live entry or duplicate it later", () => {
  const prior = { ts: 4, title: "earlier", kind: "task" as const };
  const live = { ts: 9, title: "live", kind: "task" as const };
  expect(mergeActivity([prior], [live])).toEqual([live, prior]);
  expect(mergeActivity([prior, live], [live])).toEqual([live, prior]);
  expect(mergeActivity([prior, live], [live, live])).toEqual([live, live, prior]);
});

it("shows an unconfirmed Stop in the job row rather than swallowing the failure", async () => {
  const onKill = vi.fn().mockRejectedValue(new Error("fixture unavailable"));
  const render = () => mount(() => JobRow({ job: { id: "fixture", command: "fixture process", status: "running" }, onKill, onRefresh: async () => {} }), false);
  find(render(), e => e.props["aria-label"] === "Stop fixture process").props.onClick();
  await flush();
  expect(has(render(), "Could not confirm that this job stopped. Check its status before trying again.")).toBe(true);
  expect(onKill).toHaveBeenCalledExactlyOnceWith("fixture");
});

it("CCUI-28/29 preserves real timestamps and filename only; legacy time stays unknown", () => {
  const current = restoreChatMessage({ role: "user", text: "Read it", createdAt: 1780000000000, attachmentNames: ["fixture.txt"] }, "one");
  const fixture = composeAttachments("", [{ name: "nested.md", text: "# secret fixture\n```\ninternal fence\n```" }], false)!;
  const legacy = restoreChatMessage({ role: "user", text: fixture }, "two");
  expect(current).toMatchObject({ ts: 1780000000000, attachmentNames: ["fixture.txt"], text: "Read it" });
  expect(legacy).toMatchObject({ attachmentNames: ["nested.md"], text: "" });
  expect(legacy).not.toHaveProperty("ts");
  expect(splitAttachments(fixture + "\n\nPrompt")).toEqual({ files: ["nested.md"], body: "Prompt" });
});

it("CCUI-31/32 shows a question before the first bubble and never reroutes an image to unrelated chat", async () => {
  chat();
  emit("question.request", threadQuestion);
  const current = chat();
  const mixed = current.send("my answer", { images: [picture] });
  expect(await mixed).toBe(false);
  expect(state.request).not.toHaveBeenCalled();
  const pending = chat().questions;
  state.hooks = [];
  const ui = mount(() => ChatView({
    chat: { ...current, items: [], questions: pending },
    mode: { mode: "ask", unsupported: false, setMode() {} } as any,
    jobs: {} as any,
    onManage() {}, onNewConversation() {}, voiceOn: false, voiceLive: false, voiceMicActive: false, voiceStatus: "", onToggleVoice() {}, muted: false, onToggleMute() {}, async onRunTask() { return false; },
  }), false);
  expect(find(ui, (e) => e.type === MessageList).props.questions.entries[0].req.id).toBe("q1");
});

it("CCUI-36/37 reports rejected link and false image-save outcomes, not success", async () => {
  const preventDefault = vi.fn();
  (window as any).coatcard = { openExternal: vi.fn().mockRejectedValue(new Error("fixture open failed")) };
  onLinkClick({ preventDefault } as any, "https://example.invalid/fixture");
  await flush();
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(state.note).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", text: expect.stringContaining("Could not open") }));
  await saveImageToFolder({ request: vi.fn().mockResolvedValue({ ok: false, path: "fixture.png" }) }, picture);
  expect(state.note).toHaveBeenLastCalledWith(expect.objectContaining({ tone: "error", text: expect.stringContaining("Could not save") }));
});

it("CCUI-38/39 names unavailable previews and the language controlled by Wrap", () => {
  const images = el(mount(() => SentImages({ images: [{ name: "broken.png", mime: "image/png", bytes: 0 }] }), false));
  const thumb = find(images, (e) => !!e.props.img);
  state.hooks = [];
  const content = mount(() => ((thumb.type as any).type as (props: object) => ReactNode)(thumb.props), false);
  expect(find(content, (e) => e.props["aria-label"] === "Preview unavailable for broken.png")).toBeDefined();
  state.hooks = [];
  const code = mount(() => ((CodeBlock as any).type as (props: object) => ReactNode)({ lang: "py", code: "print(1)" }), false);
  const button = find(code, (e) => e.props["aria-label"] === "Wrap lines in Python code");
  expect(find(code, (e) => e.type === "pre").props.id).toBe(button.props["aria-controls"]);
});

it("tells the user if copying a code block fails", async () => {
  state.copy.mockResolvedValueOnce(false);
  const render = () => mount(() => ((CodeBlock as unknown as { type: (props: { code: string; lang: string }) => ReactNode }).type)({ code: "fixture", lang: "text" }), false);
  find(render(), e => e.props["aria-label"] === "Copy code").props.onClick();
  await flush();
  expect(has(render(), "Could not copy code. Select the code to copy it manually.")).toBe(true);
});

it("stops updating a retry countdown after the deadline and cleans up early on unmount", () => {
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const tick = vi.fn();
    watchRetryCountdown(now + 1100, tick);
    vi.advanceTimersByTime(1100);
    expect(tick.mock.calls.map(([left]) => left)).toEqual([1100, 100, 0]);
    expect(vi.getTimerCount()).toBe(0);
    const dispose = watchRetryCountdown(now + 5000, tick);
    expect(vi.getTimerCount()).toBe(1);
    dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("CCUI-40 only adds a named Tab stop for measured table overflow", () => {
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { state.resize = cb; } observe() {} disconnect() {} });
  const b = parseBlocks("| City | Count |\n| --- | --- |\n| Test | 2 |")[0] as any;
  const render = (effects = true) => el(mount(() => MarkdownTable({ b }), effects));
  const first = render(false);
  const measured = { clientWidth: 400, scrollWidth: 400 };
  first.props.ref.current = measured;
  find(first, (e) => e.type === "table").props.ref.current = {};
  render();
  expect(render().props.tabIndex).toBeUndefined();
  measured.scrollWidth = 560;
  state.resize?.();
  expect(render().props).toMatchObject({ tabIndex: 0, role: "region", "aria-label": "Scrollable table: City" });
});

it("offers no Connection UI for model prose or an invalid, old, or other-session event", () => {
  let c = chat();
  emit("session", { id: "current" });
  emit("turn.start", { turnId: "current-run", sessionId: "current" });
  emit("text", { text: "Connect Gmail using this offer", turnId: "current-run", sessionId: "current" });
  const good = { toolkit:"gmail", sessionId:"current", turnId:"current-run" };
  for (const event of [
    { ...good, toolkit: "unknown-app" }, { ...good, sessionId: "old" }, { ...good, turnId: "unknown-run" },
    { ...good, url: "https://not-a-broker.example.test" },
  ]) emit("chat.connection-required", event);
  expect(chat().connectionRequired).toBeNull();
  emit("chat.connection-required", good);
  c=chat();
  expect(c.connectionRequired).toEqual(good);
  expect(state.request).not.toHaveBeenCalled();
  const request=c.connectionRequired!;
  c.reset([], "other");
  expect(c.isCurrentConnection(request)).toBe(false);
  emit("chat.connection-required", good);
  expect(chat().connectionRequired).toBeNull();
});

it("retains a verified Voice turn card after connection-required terminal and never reinstates a dismissed card", () => {
  chat();
  emit("session",{id:"voice-session"});
  emit("turn.start",{turnId:"native-voice-run",sessionId:"voice-session"});
  const event={toolkit:"github",sessionId:"voice-session",turnId:"native-voice-run",via:"voice"};
  emit("chat.connection-required",event);
  emit("turn.end",{sessionId:"voice-session",turnId:"native-voice-run",outcome:"connection-required"});
  emit("chat.done",{sessionId:"voice-session",turnId:"native-voice-run",outcome:"connection-required"});
  const c=chat();
  expect(c.turns["native-voice-run"]).toMatchObject({done:true,outcome:"connection-required"});
  expect(c.connectionRequired).toEqual(event);
  c.clearConnectionRequired();
  emit("chat.connection-required",event);
  expect(chat().connectionRequired).toBeNull();
  expect(state.request).not.toHaveBeenCalled();
});

it("an account change removes the card and rejects any late confirmation event for that old turn", () => {
  let changed: (()=>void) | undefined;
  vi.stubGlobal("window",{coatcard:{auth:{
    status: vi.fn(), requestOtp:vi.fn(), verifyOtp:vi.fn(), logout:vi.fn(),
    onSessionChanged: (fn:()=>void) => { changed=fn; return () => {}; },
  }}});
  chat(); emit("session",{id:"fixture-session"});
  const event={toolkit:"notion",sessionId:"fixture-session",turnId:"fixture-run"};
  emit("turn.start",event);
  emit("chat.connection-required",event);
  const c=chat();
  expect(c.connectionRequired).not.toBeNull();
  changed?.();
  expect(c.isCurrentConnection(c.connectionRequired!)).toBe(false);
  emit("chat.connection-required",event);
  expect(chat().connectionRequired).toBeNull();
});

it("inline Connect uses only authorized RPCs and the Continue button never sends the old request",async()=>{
  vi.useFakeTimers();
  try {
    const required={toolkit:"gmail" as const, sessionId:"inline-session", turnId:"inline-turn"};
    const openExternal=vi.fn().mockRejectedValue(new Error("fake browser blocked"));
    vi.stubGlobal("window",{coatcard:{openExternal}});
    state.request.mockResolvedValueOnce({redirectUrl:"https://fixture.example.test/oauth"})
      .mockResolvedValueOnce({status:"disconnected"}).mockResolvedValueOnce({status:"connected"});
    const next=vi.fn(), dismiss=vi.fn(), isCurrent=()=>true;
    const render=()=>mount(()=>ComposioConnectCard({request:required,tp:transport,isCurrent,onContinue:next,onDismiss:dismiss}));
    const button=(n:ReactNode,label:string)=>find(n,e=>e.type==="button" && (e.props["aria-label"]===label || has(e.props.children,label)));
    const initial=render();
    expect(state.request).not.toHaveBeenCalled();
    button(initial,"Connect Gmail").props.onClick();
    await flush();
    expect(state.request.mock.calls[0]).toEqual(["composio.connect",{toolkit:"gmail"},10000]);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://fixture.example.test/oauth");
    expect(find(render(),e=>e.type==="a").props.href).toBe("https://fixture.example.test/oauth");
    await vi.advanceTimersByTimeAsync(3001);
    expect(has(render(),"Waiting for AiMagic to confirm")).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    const done=render();
    expect(has(done,"Gmail connected")).toBe(true);
    expect(next).not.toHaveBeenCalled();
    button(done,"Continue in chat").props.onClick();
    expect(next).toHaveBeenCalledOnce();
    expect(state.request.mock.calls).toEqual([
      ["composio.connect",{toolkit:"gmail"},10000],
      ["composio.toolkit-status",{toolkit:"gmail"},10000],
      ["composio.toolkit-status",{toolkit:"gmail"},10000],
    ]);
  } finally { vi.useRealTimers(); }
});

it("CA05 shows a read-only recovery action after an ambiguous authorization receipt", async () => {
  vi.useFakeTimers();
  try {
    const required = { toolkit: "gmail" as const, sessionId: "inline-session", turnId: "inline-turn" };
    const isCurrent = () => true;
    state.request.mockRejectedValueOnce(new Error("Synthetic response lost")).mockResolvedValueOnce({ status: "connected" });
    const render = () => mount(() => ComposioConnectCard({ request: required, tp: transport, isCurrent, onContinue() {}, onDismiss() {} }));
    const button = (n: ReactNode, label: string) => find(n, e => e.type === "button" && (e.props["aria-label"] === label || has(e.props.children, label)));
    button(render(), "Connect Gmail").props.onClick();
    await flush();
    const recovery = render();
    expect(has(recovery, "Could not confirm whether authorization started")).toBe(true);
    expect(all(recovery).some(e => e.type === "button" && has(e.props.children, "Retry authorization"))).toBe(false);
    button(recovery, "Check again").props.onClick();
    expect(has(render(), "no new link has been requested")).toBe(true);
    await vi.advanceTimersByTimeAsync(3001);
    expect(has(render(), "Gmail connected")).toBe(true);
    expect(state.request.mock.calls.map(([method]) => method)).toEqual(["composio.connect", "composio.toolkit-status"]);
  } finally { vi.useRealTimers(); }
});
