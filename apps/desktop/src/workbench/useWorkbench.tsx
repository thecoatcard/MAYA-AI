import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ghostOut } from "../lib/motion.js";
import { isUnsupported } from "../transport.js";
import type { Page } from "../lib/types.js";
import { layoutStore } from "../lib/layout/store.js";
import { useLayout } from "../lib/layout/useLayout.js";
import { activityBadges, type ActivityBadges } from "../lib/layout/badges.js";
import { needsInputCount, runningCount } from "../lib/tasks.js";
import type { PendingImage } from "../lib/images.js";
import { toWire } from "../lib/images.js";
import { useApp } from "./appContext.js";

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
  newConversation: () => void;
  openSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => void;
  deleteSession: (id: string) => void;
  pickWorkspace: (path: string) => void;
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
    navigate("chat");
    tp.request<{ id: string }>("sessions.new").then((s) => {
      chat.reset([], s.id);
      ws.refreshSessions();
    }, (e) => chat.notice(`Could not start a new conversation: ${e?.message ?? e}`));
  }, [chat, tp, navigate, ws.refreshSessions]);

  const openSession = useCallback(async (id: string) => {
    navigate("chat");
    try {
      const s = await tp.request<{ id: string; title: string; tainted?: boolean; taintReasons?: string[]; messages: { role: "user" | "model"; text: string; images?: unknown; via?: "voice" }[] }>("sessions.load", { id });
      chat.reset(s.messages ?? [], s.id ?? id, s.title ?? null, false, s);
    } catch (e: any) { chat.notice(`Could not open conversation: ${e?.message ?? e}`); }
  }, [tp, chat, navigate]);

  const renameSession = useCallback((id: string, title: string) => {
    tp.request("sessions.rename", { id, title }).then(ws.refreshSessions, (e) => chat.notice(`Could not rename: ${e?.message ?? e}`));
  }, [tp, ws.refreshSessions, chat]);

  const deleteSession = useCallback((id: string) => {
    tp.request("sessions.delete", { id }).then(() => { if (id === chat.sessionId) chat.reset(); ws.refreshSessions(); }, (e) => chat.notice(`Could not delete: ${e?.message ?? e}`));
  }, [tp, ws.refreshSessions, chat]);

  const pickWorkspace = useCallback((path: string) => {
    ws.changeWorkspace(path).then(() => { chat.reset(); }, (e) => chat.notice(`Could not change folder: ${e?.message ?? e}`));
    navigate("chat");
  }, [ws, chat, navigate]);

  const runTask = useCallback((text: string, images?: PendingImage[]) => {
    const started = images?.length ? tp.request("tasks.create", { prompt: text, images: toWire(images) }).then((r) => tp.request("tasks.start", { id: r?.id ?? r?.task?.id })) : tp.request("task.run", { text });
    return started.then(() => { navigate("tasks"); return true; }, (e) => {
      navigate("chat");
      chat.notice(isUnsupported(e) ? "Tasks are not available in this backend version yet." : `Could not start task: ${e?.message ?? e}`);
      return false;
    });
  }, [tp, navigate, chat]);

  /** "Run" on an agent: start a background task whose prompt asks the assistant to use that agent. */
  const createTask = taskStore.create;
  const runAgent = useCallback(async (prompt: string): Promise<string | null> => {
    const r = await createTask(prompt);
    if (r.task || !r.error) navigate("tasks");
    return r.error ?? null;
  }, [createTask, navigate]);

  const running = runningCount(taskStore.tasks);
  const needs = Math.max(needsInputCount(taskStore.tasks), Object.keys(taskInbox.counts).length);
  const badges = useMemo(() => activityBadges({ tasksRunning: running, tasksNeedInput: needs }), [running, needs]);

  const api: WorkbenchApi = {
    page, navigate, activate, narrow, drawerOpen, setDrawerOpen,
    sideBarShown: narrow ? drawerOpen : layout.zones.sideBar.visible,
    toggleSideBar, toggleBottomPanel, toggleRightPanel, workspaceOpen, setWorkspaceOpen, openWorkspace, badges, bodyRef, editorRef,
    newConversation, openSession, renameSession, deleteSession, pickWorkspace, runTask, runAgent,
  };
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
