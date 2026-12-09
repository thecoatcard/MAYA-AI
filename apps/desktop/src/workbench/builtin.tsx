import { registerPanelView, registerSideBarView, registerStatusItem } from "./registry.js";
import { BackendItem, BellItem, BranchItem, LayoutItem, MockItem, ModeItem, ModelItem, ProblemsItem, TasksItem, ThemeItem, VoiceItem, WorkspaceItem } from "./statusItems.js";
import { TerminalPanel } from "./panels/TerminalPanel.js";
import { JobsPanel, useJobsBadge } from "./panels/JobsPanel.js";
import { ProblemsPanel, useProblemsBadge } from "./panels/ProblemsPanel.js";
import { OutputPanel } from "./panels/OutputPanel.js";
import { PlanPanel, usePlanBadge } from "./panels/PlanPanel.js";
import { TaskPanel, useTaskBadge } from "./panels/TaskPanel.js";
import { PreviewPanel } from "./panels/PreviewPanel.js";
import { CheckpointsPanel, useCheckpointsBadge } from "./panels/CheckpointsPanel.js";
import { useTerminalBadge } from "./panels/terminalBadge.js";
import { ChatSideBar } from "./views/ChatSideBar.js";
import { TasksSideBar } from "./views/TasksSideBar.js";
import { ArtifactsSideBar } from "./views/ArtifactsSideBar.js";
import { MemorySideBar } from "./views/MemorySideBar.js";
import { ActivitySideBar, ExtensionsSideBar, SettingsSideBar } from "./views/InfoSideBars.js";

let done = false;
/** Built-in contributions. Idempotent; called once by the shell. */
export function registerBuiltins() {
  if (done) return;
  done = true;
  registerSideBarView({ id: "chat", title: "Conversations", render: () => <ChatSideBar /> });
  registerSideBarView({ id: "tasks", title: "Tasks", render: () => <TasksSideBar /> });
  registerSideBarView({ id: "artifacts", title: "Artifacts", render: () => <ArtifactsSideBar /> });
  registerSideBarView({ id: "memory", title: "Memory", render: () => <MemorySideBar /> });
  registerSideBarView({ id: "extensions", title: "Extensions", render: () => <ExtensionsSideBar /> });
  registerSideBarView({ id: "activity", title: "Activity", render: () => <ActivitySideBar /> });
  registerSideBarView({ id: "settings", title: "Settings", render: () => <SettingsSideBar /> });
  // Bottom panel
  registerPanelView({ id: "terminal", title: "Terminal", zone: "bottomPanel", order: 0, render: () => <TerminalPanel />, useBadge: useTerminalBadge });
  registerPanelView({ id: "jobs", title: "Jobs", zone: "bottomPanel", order: 1, render: () => <JobsPanel />, useBadge: useJobsBadge });
  registerPanelView({ id: "problems", title: "Problems", zone: "bottomPanel", order: 2, render: () => <ProblemsPanel />, useBadge: useProblemsBadge });
  registerPanelView({ id: "output", title: "Output", zone: "bottomPanel", order: 3, render: () => <OutputPanel /> });
  // Right panel (secondary side bar)
  registerPanelView({ id: "plan", title: "Plan", zone: "rightPanel", order: 0, render: () => <PlanPanel />, useBadge: usePlanBadge });
  registerPanelView({ id: "task", title: "Task", zone: "rightPanel", order: 1, render: () => <TaskPanel />, useBadge: useTaskBadge });
  registerPanelView({ id: "preview", title: "Preview", zone: "rightPanel", order: 2, render: () => <PreviewPanel /> });
  registerPanelView({ id: "checkpoints", title: "Undo", zone: "rightPanel", order: 3, render: () => <CheckpointsPanel />, useBadge: useCheckpointsBadge });
  // Status bar: lower priority hides first when the window is narrow
  registerStatusItem({ id: "workspace", side: "left", order: 0, priority: 80, render: () => <WorkspaceItem /> });
  registerStatusItem({ id: "branch", side: "left", order: 10, priority: 40, render: () => <BranchItem /> });
  registerStatusItem({ id: "tasks", side: "left", order: 20, priority: 60, render: () => <TasksItem /> });
  registerStatusItem({ id: "problems", side: "left", order: 30, priority: 90, render: () => <ProblemsItem /> });
  registerStatusItem({ id: "mode", side: "left", order: 40, priority: 85, render: () => <ModeItem /> });
  registerStatusItem({ id: "mock", side: "left", order: 50, priority: 10, render: () => <MockItem /> });
  registerStatusItem({ id: "model", side: "right", order: 0, priority: 30, render: () => <ModelItem /> });
  registerStatusItem({ id: "voice", side: "right", order: 10, priority: 50, render: () => <VoiceItem /> });
  registerStatusItem({ id: "theme", side: "right", order: 20, priority: 35, render: () => <ThemeItem /> });
  registerStatusItem({ id: "layout", side: "right", order: 30, priority: 45, render: () => <LayoutItem /> });
  registerStatusItem({ id: "bell", side: "right", order: 40, priority: 95, render: () => <BellItem /> });
  registerStatusItem({ id: "backend", side: "right", order: 50, priority: 100, render: () => <BackendItem /> });
}
