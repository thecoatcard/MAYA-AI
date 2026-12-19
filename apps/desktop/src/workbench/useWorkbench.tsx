import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ghostOut } from "../lib/motion.js";
import { isUnsupported } from "../transport.js";
import type { Page } from "../lib/types.js";
import { layoutStore } from "../lib/layout/store.js";
import { useLayout } from "../lib/layout/useLayout.js";
import { activityBadges, type ActivityBadges } from "../lib/layout/badges.js";
import { runningCount, taskDisplayCounts } from "../lib/tasks.js";
import type { PendingImage } from "../lib/images.js";
import { toWire } from "../lib/images.js";
import { notify } from "../lib/workbench/notify.js";
import { useApp } from "./appContext.js";
import { createConversationQueue, shouldClearDeletedConversation } from "../lib/conversationDraft.js";

export const NARROW_QUERY = "(max-width: 759px)";

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof matchMedia === "function" && matchMedia(NARROW_QUERY).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(NARROW_QUERY);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    on();
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

export interface WorkbenchApi {
  /** the active activity doubles as the page shown in the editor area */
  page: Page;
  navigate: (p: Page) => void;
  /** click on an activity icon: another activity navigates, the active one toggles the side bar */
  activate: (p: Page) => void;
  narrow: boolean;
  /** narrow windows: the side bar is an overlay drawer */
  drawerOpen: boolean;
  setDrawerOpen: (v: boolean) => void;
  /** user-visible state of the side bar (drawer when narrow, the stored zone flag otherwise) */
  sideBarShown: boolean;
  toggleSideBar: () => void;
  toggleBottomPanel: () => void;
  toggleRightPanel: () => void;
  workspaceOpen: boolean;
  setWorkspaceOpen: (v: boolean) => void;
  openWorkspace: () => void;
  badges: ActivityBadges;
  /** refs the shell attaches (ghost transition, intro) */
  bodyRef: RefObject<HTMLDivElement | null>;
  editorRef: RefObject<HTMLElement | null>;
  // conversation / task actions (chat state itself stays in useChat)
  draftScope: string;
  conversationSwitching: boolean;
  conversationNavigationError: string | null;
  readConversationRevision: () => number;
  newConversation: () => void;
  openSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<string | null>;
  deleteSession: (id: string) => void;
  pickWorkspace: (path: string, options?: { navigateOnSuccess?: boolean }) => Promise<boolean>;
  runTask: (text: string, images?: PendingImage[]) => Promise<boolean>;
  runAgent: (prompt: string) => Promise<string | null>;
}

const Ctx = createContext<WorkbenchApi | null>(null);
export function useWorkbench(): WorkbenchApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWorkbench must be used inside <WorkbenchProvider>");
  return v;
}

/** Page routing, activity state, panel toggles and the conversation/task actions (the former middle of App.tsx). */
export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const { tp, chat, ws, taskStore, taskInbox } = useApp();
  const layout = useLayout();
  const page = layout.activityBar.active as Page;
  const narrow = useNarrow();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLElement>(null);
  const selection = useRef(0);
  const enqueue = useRef(createConversationQueue()).current;
  const [conversationSwitching, setConversationSwitching] = useState(false);
  const [conversationNavigationError, setConversationNavigationError] = useState<string | null>(null);
  const readConversationRevision = useCallback(() => selection.current, []);
  const activeSession = useRef(chat.sessionId);
  if (!conversationSwitching) activeSession.current = chat.sessionId;
  const [draftScope, setDraftScope] = useState("new:0");
  const scopeBySession = useRef(new Map<string, string>());
  useEffect(() => {
    if (!conversationSwitching && chat.sessionId && !scopeBySession.current.has(chat.sessionId)) scopeBySession.current.set(chat.sessionId, draftScope);
  }, [chat.sessionId, draftScope, conversationSwitching]);
  useEffect(() => { if (!narrow) setDrawerOpen(false); }, [narrow]);

  const navigate = useCallback((p: Page) => {
    if (p !== layoutStore.getState().activityBar.active && bodyRef.current && editorRef.current) ghostOut(bodyRef.current, editorRef.current);
    layoutStore.setActive(p);
    if (narrow) setDrawerOpen(false);
  }, [narrow]);

  const toggleSideBar = useCallback(() => { if (narrow) setDrawerOpen((v) => !v); else layoutStore.toggleZone("sideBar"); }, [narrow]);
  const activate = useCallback((p: Page) => { if (p === layoutStore.getState().activityBar.active) toggleSideBar(); else navigate(p); }, [navigate, toggleSideBar]);
  const toggleBottomPanel = useCallback(() => layoutStore.toggleZone("bottomPanel"), []);
  const toggleRightPanel = useCallback(() => layoutStore.toggleZone("rightPanel"), []);

  const openWorkspace = useCallback(() => {
    navigate("chat");
    if (narrow) setDrawerOpen(true); else layoutStore.setZone("sideBar", { visible: true });
    setWorkspaceOpen(true);
  }, [navigate, narrow]);

  const newConversation = useCallback(() => {
    const next = ++selection.current;
    setConversationNavigationError(null);
    setConversationSwitching(true);
    navigate("chat");
    void enqueue(async () => {
      if (next !== selection.current) return;
      try {
        const created = await tp.request<{ id: string }>("sessions.new");
        if (next !== selection.current) return;
        if (typeof created?.id !== "string" || !created.id) throw new Error("The new conversation was not confirmed.");
        activeSession.current = created.id;
        setDraftScope("new:" + next);
        chat.reset([], created.id);
        ws.refreshSessions();
        setConversationSwitching(false);
      } catch (e: any) {
        if (next === selection.current) {
          const message = `Could not start a conversation: ${e?.message ?? e}. Your draft is still here. Try New chat again or open an existing conversation before sending.`;
          setConversationNavigationError(message);
          chat.notice(message);
        }
      }
    });
  }, [chat, tp, navigate, ws.refreshSessions, enqueue]);

  const openSession = useCallback(async (id: string) => {
    const request = ++selection.current;
    navigate("chat");
    setConversationNavigationError(null);
    setConversationSwitching(true);
    await enqueue(async () => {
    if (request !== selection.current) return;
    try {
      const s = await tp.request<{ id: string; title: string; messages: { role: "user" | "model"; text: string; images?: unknown; via?: "voice"; createdAt?: unknown; attachmentNames?: unknown }[]; todos?: unknown }>("sessions.load", { id });
      if (request !== selection.current) return;
      const resolved = s.id ?? id;
      activeSession.current = resolved;
      setDraftScope(scopeBySession.current.get(resolved) ?? "saved:" + resolved);
      chat.reset(s.messages ?? [], resolved, s.title ?? null, s.todos);
    } catch (e: any) {
      if (request !== selection.current) return;
      // A superseded stateful RPC may already have changed the sidecar. Re-sync before enabling sends.
      try {
        if (activeSession.current) {
          const restored = await tp.request<{ id: string; title: string; messages: { role: "user" | "model"; text: string; images?: unknown; via?: "voice"; createdAt?: unknown; attachmentNames?: unknown }[]; todos?: unknown }>("sessions.load", { id: activeSession.current });
          if (request !== selection.current) return;
          chat.reset(restored.messages ?? [], restored.id, restored.title, restored.todos);
        } else {
          const created = await tp.request<{ id: string }>("sessions.new");
          if (request !== selection.current) return;
          chat.reset([], created.id);
        }
      } catch {
        if (request === selection.current) {
          const message = "Could not verify the active conversation. Open a conversation or start a new one before sending.";
          setConversationNavigationError(message);
          chat.notice(message);
        }
        return;
      }
      chat.notice(`Could not open conversation: ${e?.message ?? e}`);
    }
    if (request === selection.current) setConversationSwitching(false);
    });
  }, [tp, chat, navigate, enqueue]);

  const renameSession = useCallback(async (id: string, title: string) => {
    try {
      const reply = await tp.request<{ ok?: boolean }>("sessions.rename", { id, title });
      if (reply?.ok !== true) throw new Error("The change was not confirmed.");
      ws.refreshSessions();
      return null;
    } catch (e: any) { return `Could not rename: ${e?.message ?? e}`; }
  }, [tp, ws.refreshSessions]);

  const deleteSession = useCallback((id: string) => {
    const at = selection.current;
    void enqueue(async () => {
    await tp.request("sessions.delete", { id }).then(() => {
      if (shouldClearDeletedConversation(id, activeSession.current, at, selection.current)) {
        activeSession.current = null;
        setDraftScope("new:" + ++selection.current);
        chat.reset();
      }
      ws.refreshSessions();
    }, (e) => chat.notice(`Could not delete: ${e?.message ?? e}`));
    });
  }, [tp, ws.refreshSessions, chat, enqueue]);

  const pickWorkspace = useCallback(async (path: string, options?: { navigateOnSuccess?: boolean }) => {
    const request = ++selection.current;
    setConversationNavigationError(null);
    setConversationSwitching(true);
    let confirmed = false;
    if (!options?.navigateOnSuccess) navigate("chat");
    await enqueue(async () => {
      if (request !== selection.current) return;
      try {
        await ws.changeWorkspace(path);
        if (request !== selection.current) return;
        activeSession.current = null;
        scopeBySession.current.clear();
        setDraftScope("new:" + request);
        chat.reset();
        setConversationSwitching(false);
        confirmed = true;
      } catch (e: any) {
        if (request === selection.current) {
          const message = `Could not change folder: ${e?.message ?? e}. Reopen a conversation before sending.`;
          setConversationNavigationError(message);
          chat.notice(message);
        }
      }
    });
    if (confirmed && options?.navigateOnSuccess && request === selection.current) navigate("chat");
    return confirmed;
  }, [ws, chat, navigate, enqueue]);

  const runTask = useCallback(async (text: string, images?: PendingImage[]): Promise<boolean> => {
    const revision = selection.current;
    const current = () => revision === selection.current && layoutStore.getState().activityBar.active === "chat";
    const report = (message: string) => { if (current()) chat.notice(message); };
    let id: string;
    try {
      const reply = images?.length
        ? await tp.request("tasks.create", { prompt: text, images: toWire(images) })
        : await tp.request("task.run", { text });
      const received = reply?.id ?? reply?.task?.id;
      if (typeof received !== "string" || !received) {
        report("Task creation could not be confirmed. Your draft is still here. Check Tasks before retrying.");
        return false;
      }
      id = received;
    } catch (error) {
      report(isUnsupported(error) ? "Tasks are not available in this backend version. Your draft is still here."
        : "Task creation could not be confirmed. Your draft is still here. Check Tasks before retrying.");
      return false;
    }
    if (images?.length && current()) {
      try {
        const started = await tp.request("tasks.start", { id });
        if ((started?.id ?? started?.task?.id) !== id) throw new Error("Unconfirmed start");
      } catch {
        // Creation was confirmed. Do not submit the same draft again just
        // because the separate start request did not confirm its outcome.
        if (current()) {
          notify.push({ text: "Task created. Check its status in Tasks before starting it again.", tone: "warn" });
          navigate("tasks");
        }
        return true;
      }
    }
    if (current()) navigate("tasks");
    return true;
  }, [tp, navigate, chat]);

  /** "Run" on an agent: start a background task whose prompt asks the assistant to use that agent. */
  const createTask = taskStore.create;
  const runAgent = useCallback(async (prompt: string): Promise<string | null> => {
    const r = await createTask(prompt);
    if (r.task || !r.error) navigate("tasks");
    return r.error ?? null;
  }, [createTask, navigate]);

  const running = runningCount(taskStore.tasks);
  const needs = taskDisplayCounts(taskStore.tasks, taskInbox.counts)["waiting-input"];
  const badges = useMemo(() => activityBadges({ tasksRunning: running, tasksNeedInput: needs }), [running, needs]);

  const api: WorkbenchApi = {
    page, navigate, activate, narrow, drawerOpen, setDrawerOpen,
    sideBarShown: narrow ? drawerOpen : layout.zones.sideBar.visible,
    toggleSideBar, toggleBottomPanel, toggleRightPanel, workspaceOpen, setWorkspaceOpen, openWorkspace, badges, bodyRef, editorRef,
    draftScope: JSON.stringify([ws.workspace?.cwd ?? null, draftScope]), conversationSwitching, conversationNavigationError, readConversationRevision, newConversation, openSession, renameSession, deleteSession, pickWorkspace, runTask, runAgent,
  };
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
