import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { installPressFeedback, preloadPlugins } from "../lib/motion.js";
import type { Page } from "../lib/types.js";
import { EDITOR_MIN_W, editorMinHeight, ZONE_LIMITS, type ZoneId } from "../lib/layout/schema.js";
import { clampSize, fitHorizontal, fitVertical, snapSize } from "../lib/layout/sizes.js";
import { layoutStore } from "../lib/layout/store.js";
import { useLayout } from "../lib/layout/useLayout.js";
import { TitleBar } from "../components/TitleBar.js";
import { StatusBar } from "../components/StatusBar.js";
import { ChatView } from "../components/ChatView.js";
import { KeepMounted } from "./KeepMounted.js";
import { useApp } from "./appContext.js";
import { WorkbenchProvider, useWorkbench } from "./useWorkbench.js";
import { ActivityBar } from "./ActivityBar.js";
import { Zone } from "./Zone.js";
import { PanelHost } from "./PanelHost.js";
import { Slot, useSideBarViews } from "./registry.js";
import { registerBuiltins } from "./builtin.js";
import { useWorkbenchKeys } from "./useWorkbenchKeys.js";
import { StartupGuideProvider } from "../components/StartupGuide.js";
import { InstagramDraftProvider } from "../components/InstagramDraft.js";
import { FeedBridge } from "./FeedBridge.js";
import { Toasts } from "../components/Toasts.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { lazyPage } from "./lazyPage.js";

// Secondary pages load on demand so the chat view ships in a small main chunk.
const tasksLazy = lazyPage(() => import("../pages/TasksPage.js").then((m) => ({ default: m.TasksPage })));
const TasksPage = tasksLazy.Page;
const artifactsLazy = lazyPage(() => import("../pages/ArtifactsPage.js").then((m) => ({ default: m.ArtifactsPage })));
const ArtifactsPage = artifactsLazy.Page;
const memoryLazy = lazyPage(() => import("../pages/MemoryPage.js").then((m) => ({ default: m.MemoryPage })));
const MemoryPage = memoryLazy.Page;
const extensionsLazy = lazyPage(() => import("../pages/ExtensionsPage.js").then((m) => ({ default: m.ExtensionsPage })));
const ExtensionsPage = extensionsLazy.Page;
const activityLazy = lazyPage(() => import("../pages/ActivityPage.js").then((m) => ({ default: m.ActivityPage })));
const ActivityPage = activityLazy.Page;
const settingsLazy = lazyPage(() => import("../pages/SettingsPage.js").then((m) => ({ default: m.SettingsPage })));
const SettingsPage = settingsLazy.Page;

registerBuiltins();

function PageFallback() {
  return <div className="page-fallback" role="status" aria-label="Loading"><span className="skeleton-lines wide" aria-hidden="true"><i /><i /><i /></span></div>;
}

const PAGE_TITLE: Record<Exclude<Page, "chat">, string> = { tasks: "Tasks", artifacts: "Artifacts", memory: "Memory", extensions: "Extensions", activity: "Activity", settings: "Settings" };

const PAGE_RESET: Record<Exclude<Page, "chat">, () => void> = { tasks: tasksLazy.reset, artifacts: artifactsLazy.reset, memory: memoryLazy.reset, extensions: extensionsLazy.reset, activity: activityLazy.reset, settings: settingsLazy.reset };

/** The editor area: the page of the active activity. */
function EditorContent() {
  const { chat, mode, jobs, voice, ws, taskStore, taskInbox } = useApp();
  const wb = useWorkbench();
  return (
    <>
      <KeepMounted active={wb.page === "chat"} className="editor-chat">
        <ErrorBoundary scope="page" name="Chat">
        <ChatView chat={chat} mode={mode} jobs={jobs} workspaceName={ws.workspace?.name} onManage={wb.openWorkspace} onNewConversation={wb.newConversation} hidden={wb.page !== "chat"}
          voiceOn={voice.voiceOn} voiceLive={voice.live} voiceMicActive={voice.micActive} voiceStatus={voice.status} voiceCaption={voice.caption} onToggleVoice={() => void voice.toggleVoice()} muted={voice.muted} onToggleMute={voice.toggleMute} onRunTask={wb.runTask} />
        </ErrorBoundary>
      </KeepMounted>
      {wb.page !== "chat" && (
        <ErrorBoundary key={wb.page} scope="page" name={PAGE_TITLE[wb.page]} resetKey={wb.page} onRetry={PAGE_RESET[wb.page]}>
          <Suspense fallback={<PageFallback />}>
            {wb.page === "tasks" && <TasksPage store={taskStore} inbox={taskInbox} mode={mode.mode} />}
            {wb.page === "artifacts" && <ArtifactsPage />}
            {wb.page === "memory" && <MemoryPage />}
            {wb.page === "extensions" && <ExtensionsPage onRunAgent={wb.runAgent} />}
            {wb.page === "activity" && <ActivityPage />}
            {wb.page === "settings" && <SettingsPage />}
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
}

/** Size of the area below the title bar (the workbench body) and the activity bar width, kept in state for the fit maths. */
function useBodySize(el: React.RefObject<HTMLDivElement | null>) {
  const [s, setS] = useState({ w: typeof innerWidth === "number" ? innerWidth : 1200, h: typeof innerHeight === "number" ? innerHeight - 84 : 700, ab: 48 });
  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const read = () => {
      const r = node.getBoundingClientRect();
      const ab = node.querySelector<HTMLElement>(".activity-bar")?.offsetWidth ?? 48;
      setS((p) => (Math.abs(p.w - r.width) < 0.5 && Math.abs(p.h - r.height) < 0.5 && p.ab === ab ? p : { w: r.width, h: r.height, ab }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(node);
    return () => ro.disconnect();
  }, [el]);
  return s;
}

function Shell() {
  const { chat, mode } = useApp();
  const wb = useWorkbench();
  const layout = useLayout();
  const views = useSideBarViews();
  const size = useBodySize(wb.bodyRef);
  useWorkbenchKeys(wb);

  // Global: delegated button press feedback, plugin preload once idle.
  useEffect(() => { preloadPlugins(); return installPressFeedback(); }, []);


  const sb = layout.zones.sideBar, rp = layout.zones.rightPanel, bp = layout.zones.bottomPanel;
  const sl = ZONE_LIMITS.sideBar as { min: number; max: number; def: number }, rl = ZONE_LIMITS.rightPanel as { min: number; max: number; def: number }, bl = ZONE_LIMITS.bottomPanel as { min: number; def: number };
  const sideView = views.find((v) => v.id === wb.page);
  const container = Math.max(0, size.w - size.ab);

  // Effective sizes: stored sizes are never rewritten by the window; they are clamped here so the editor keeps its minimum.
  const sideWanted = !wb.narrow && sb.visible && !!sideView;
  const fit = fitHorizontal(container, { visible: sideWanted, size: sb.size }, { visible: rp.visible && !wb.narrow, size: rp.size });
  const drawerMax = Math.max(0, Math.min(sl.max, container - 24));
  const drawerMin = Math.min(drawerMax, sl.min);
  const sideSize = wb.narrow ? (wb.drawerOpen && sideView ? clampSize(sb.size, drawerMin, drawerMax, container) : 0) : fit.sideBar;
  const sideMax = wb.narrow ? drawerMax : Math.max(sl.min, Math.min(sl.max, container - EDITOR_MIN_W - (rp.visible ? rl.min : 0)));
  const rightMax = Math.max(rl.min, Math.min(rl.max, container - EDITOR_MIN_W - fit.sideBar));
  const maxed = bp.visible && bp.maximized;
  const bottomSize = maxed ? size.h : fitVertical(size.h, { visible: bp.visible, size: bp.size });
  const bottomMax = Math.max(bl.min, Math.min(Math.round(size.h * 0.7), size.h - editorMinHeight(size.h)));

  const commit = useCallback((id: ZoneId, min: number, max: number, cont: number) => (raw: number) => {
    const r = snapSize(raw, min, max, cont);
    layoutStore.setZone(id, r.collapsed ? { visible: false } : { visible: true, size: r.size });
  }, []);
  const reset = (id: ZoneId) => () => layoutStore.setZone(id, { visible: true, size: ZONE_LIMITS[id].def });
  const keySize = (id: ZoneId) => (s: number) => layoutStore.setZone(id, { size: s });
  const toggle = (id: ZoneId) => () => layoutStore.toggleZone(id);

  const searchPending = useRef(false);
  const [searchRequest, requestSearchFocus] = useState(0);
  const searchConversations = () => {
    searchPending.current = true;
    wb.navigate("chat");
    if (wb.narrow) wb.setDrawerOpen(true);
    else layoutStore.setZone("sideBar", { visible: true });
    requestSearchFocus((v) => v + 1);
  };
  const drawer = wb.narrow && wb.drawerOpen && !!sideView && sideSize > 0;
  const closeDrawer = useCallback(() => wb.setDrawerOpen(false), [wb.setDrawerOpen]);
  useLayoutEffect(() => {
    if (!drawer) return;
    const panel = document.getElementById("workbench-sidebar");
    const previous = document.activeElement;
    panel?.querySelector<HTMLElement>("[data-close-drawer]")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeDrawer(); return; }
      if (event.key !== "Tab" || !panel) return;
      const enabled = Array.from(panel.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, [tabindex]"))
        .filter((item) => item.tabIndex >= 0 && !item.matches(":disabled") && item.getClientRects().length && !item.closest("[inert]"));
      const first = enabled[0], last = enabled.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const target = previous instanceof HTMLElement && previous.isConnected && !panel?.contains(previous) && previous !== document.body
        ? previous : document.querySelector<HTMLElement>("[data-sidebar-toggle]");
      target?.focus();
    };
  }, [drawer, closeDrawer]);

  useLayoutEffect(() => {
    if (!searchPending.current || sideSize === 0 || wb.page !== "chat") return;
    const field = document.querySelector<HTMLElement>('#workbench-sidebar input[aria-label="Search conversations"]');
    if (field) { searchPending.current = false; field.focus(); }
  }, [searchRequest, sideSize, wb.page]);

  const title = wb.page === "chat" ? chat.title : PAGE_TITLE[wb.page];
  const skip = (e: React.MouseEvent) => { e.preventDefault(); document.getElementById("editor")?.focus(); };
  const sideBody: ReactNode = sideView ? <ErrorBoundary scope="zone" name={`${sideView.title} side bar`} resetKey={sideView.id}><Slot key={sideView.id} render={sideView.render} /></ErrorBoundary> : null;

  return (
    <div className={`shell ${wb.narrow ? "narrow" : ""}`}>
      <a className="skip-link" href="#editor" onClick={skip}>Skip to editor</a>
      <TitleBar title={title} sideBarShown={wb.sideBarShown} onToggleSidebar={wb.toggleSideBar} onSearch={searchConversations} onSettings={() => wb.navigate("settings")} />
      <div className="wb-body" ref={wb.bodyRef}>
        <ActivityBar page={wb.page} onActivate={wb.activate} badges={wb.badges} />
        {drawer && <div className="scrim" onClick={closeDrawer} aria-hidden="true" />}
        <Zone pane="side-bar" tag="aside" label="Side bar" className={`side-bar${wb.narrow ? " overlay" : ""}`} axis="x" edge="end" size={sideSize}
          animateKey={wb.narrow ? `drawer:${wb.drawerOpen}` : `${sb.visible}|${sb.size}`} min={sl.min} max={sideMax} container={container} defaultSize={sl.def} resizable={!wb.narrow}
          onCommit={commit("sideBar", sl.min, sideMax, container)} onKeySize={keySize("sideBar")} onToggle={toggle("sideBar")} onReset={reset("sideBar")}>
          <div id="workbench-sidebar" className="wb-sidebar-content" role={drawer ? "dialog" : undefined} aria-modal={drawer || undefined} aria-label={drawer ? "Side navigation" : undefined} inert={sideSize === 0 || undefined}>
            {drawer && <button className="wb-drawer-close" type="button" data-close-drawer="" onClick={closeDrawer}>Close navigation</button>}
            {sideBody}
          </div>
        </Zone>
        <div className="wb-center" inert={drawer || undefined}>
          <main className="editor" id="editor" data-pane="editor" tabIndex={-1} ref={wb.editorRef} inert={maxed || undefined}><EditorContent /></main>
          <Zone pane="bottom-panel" tag="section" label="Panel" className="bottom-panel" axis="y" edge="start" size={bottomSize}
            animateKey={`${bp.visible}|${bp.size}|${maxed}`} min={bl.min} max={bottomMax} container={size.h} defaultSize={bl.def} resizable={!maxed}
            onCommit={commit("bottomPanel", bl.min, bottomMax, size.h)} onKeySize={keySize("bottomPanel")} onToggle={toggle("bottomPanel")} onReset={reset("bottomPanel")}>
            <PanelHost zone="bottomPanel" title="Panel" />
          </Zone>
        </div>
        <Zone pane="right-panel" tag="aside" label="Right panel" className="right-panel" axis="x" edge="start" size={fit.rightPanel}
          animateKey={`${rp.visible}|${rp.size}`} min={rl.min} max={rightMax} container={container} defaultSize={rl.def}
          onCommit={commit("rightPanel", rl.min, rightMax, container)} onKeySize={keySize("rightPanel")} onToggle={toggle("rightPanel")} onReset={reset("rightPanel")}>
          <PanelHost zone="rightPanel" title="Right panel" />
        </Zone>
      </div>
      <StatusBar mode={mode.unsupported ? undefined : mode.mode} />
      <FeedBridge />
      <Toasts />
    </div>
  );
}

/** Workbench shell: title bar, activity bar, side bar, editor area, right and bottom panel slots, status bar. */
export function Workbench() {
  return <WorkbenchProvider><StartupGuideProvider><InstagramDraftProvider><Shell /></InstagramDraftProvider></StartupGuideProvider></WorkbenchProvider>;
}
