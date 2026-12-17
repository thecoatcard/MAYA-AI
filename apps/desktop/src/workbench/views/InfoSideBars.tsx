import { useMemo, useState } from "react";
import { ActivityIcon, GearIcon, PlugIcon, PuzzleIcon, TasksIcon, ToolIcon, MicIcon, AlertIcon, BrainIcon, SunIcon, FolderIcon, LockIcon, ListIcon, InfoIcon } from "../../components/Icons.js";
import { useEvent, useRequest } from "../../hooks/useTransport.js";
import type { AgentsList, McpList, SkillsList } from "../../lib/extensions.js";
import type { ActivityItem } from "../../lib/types.js";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "../../lib/settings/nav.js";
import { intents, useIntents, type ExtTab } from "../../lib/sidebar/intents.js";
import { useWorkbench } from "../useWorkbench.js";
import { SectionList, ViewChrome, useViewState, type SectionItem } from "./parts.js";

/* ---------------- Extensions ---------------- */

const EXT_STORE = "coatcard.extensions.tab";
export const storedExtTab = (): ExtTab => { try { const v = localStorage.getItem(EXT_STORE); if (v === "skills" || v === "mcp" || v === "agents") return v; } catch { /* storage unavailable */ } return "skills"; };

export function ExtensionsSideBar() {
  const wb = useWorkbench();
  const { extTab } = useIntents();
  const skills = useRequest<SkillsList>("skills.list");
  const mcp = useRequest<McpList>("mcp.list");
  const agents = useRequest<AgentsList>("agents.list");
  const active = extTab?.tab ?? storedExtTab();
  const items: SectionItem[] = [
    { id: "skills", label: "Skills", icon: <PuzzleIcon size={14} />, count: skills.data?.skills.length, badge: { n: (skills.data?.skills ?? []).filter((s) => s.scope === "project" && s.status === "disabled").length, label: "Skills waiting for approval" } },
    { id: "mcp", label: "MCP servers", icon: <PlugIcon size={14} />, count: mcp.data?.servers.length, badge: { n: (mcp.data?.servers ?? []).filter((s) => s.status === "needs-approval").length, label: "MCP servers waiting for approval" } },
    { id: "agents", label: "Agents", icon: <BrainIcon size={14} />, count: agents.data?.agents.length, badge: { n: (agents.data?.agents ?? []).filter((a) => a.scope === "project" && a.status === "disabled").length, label: "Agents waiting for approval" } },
  ];
  const loading = (skills.loading && !skills.data) || (mcp.loading && !mcp.data) || (agents.loading && !agents.data);
  return (
    <ViewChrome id="extensions" title="Extensions" loading={loading}>
      <SectionList viewId="extensions" label="Extension types" items={items} selectedId={wb.page === "extensions" ? active : null}
        onSelect={(id) => { wb.navigate("extensions"); intents.setExtTab(id as ExtTab); }} />
      <p className="sb-hint">A badge means something from a project is waiting for your approval.</p>
    </ViewChrome>
  );
}

/* ---------------- Activity ---------------- */

export type ActivityKindFilter = "all" | ActivityItem["kind"];
const KIND_ITEMS: { id: ActivityKindFilter; label: string; icon: React.ReactNode }[] = [
  { id: "all", label: "All events", icon: <ActivityIcon size={14} /> }, { id: "tool", label: "Tool calls", icon: <ToolIcon size={14} /> },
  { id: "task", label: "Tasks", icon: <TasksIcon size={14} /> }, { id: "voice", label: "Voice", icon: <MicIcon size={14} /> }, { id: "error", label: "Errors", icon: <AlertIcon size={14} /> },
];

export function ActivitySideBar() {
  const wb = useWorkbench();
  const r = useRequest<ActivityItem[]>("activity.list");
  useEvent("activity", (d) => { if (d?.item) r.setData((p) => [d.item, ...(p ?? [])].slice(0, 500)); });
  // shared with the Activity page: it filters its timeline by the same key
  const [kind, setKind] = useViewState<ActivityKindFilter>("activity", "kind", "all", true);
  const counts = useMemo(() => { const c: Record<string, number> = { all: r.data?.length ?? 0 }; for (const a of r.data ?? []) c[a.kind] = (c[a.kind] ?? 0) + 1; return c; }, [r.data]);
  const items: SectionItem[] = KIND_ITEMS.map((k) => ({ id: k.id, label: k.label, icon: k.icon, count: r.data ? counts[k.id] ?? 0 : undefined }));
  return (
    <ViewChrome id="activity" title="Activity" loading={r.loading && !r.data}>
      <SectionList viewId="activity" label="Filter by event kind" items={items} selectedId={kind} onSelect={(id) => { setKind(id as ActivityKindFilter); wb.navigate("activity"); }} />
    </ViewChrome>
  );
}

/* ---------------- Settings: the section list ---------------- */

const SECTION_ICON: Record<SettingsSectionId, React.ReactNode> = {
  general: <GearIcon size={14} />, appearance: <SunIcon size={14} />, voice: <MicIcon size={14} />, connections: <PlugIcon size={14} />, files: <FolderIcon size={14} />, agents: <PuzzleIcon size={14} />,
  data: <BrainIcon size={14} />, privacy: <LockIcon size={14} />, shortcuts: <ListIcon size={14} />, updates: <InfoIcon size={14} />, about: <InfoIcon size={14} />,
};
export const settingsSectionItems = (): SectionItem[] => SETTINGS_SECTIONS.map((s) => ({ id: s.id, label: s.label, icon: SECTION_ICON[s.id] }));

/** The side bar IS the section navigation of the Settings page while it is on screen (the page shows its own list otherwise). */
export function SettingsSideBar() {
  const wb = useWorkbench();
  const { settingsSection } = useIntents();
  const [search, setSearch] = useState("");
  const groups = [
    { label: "App", ids: ["general", "appearance", "voice", "updates", "shortcuts"] },
    { label: "Workspace", ids: ["connections", "files", "agents"] },
    { label: "Your data", ids: ["data", "privacy"] },
    { label: "Help", ids: ["about"] },
  ];
  const query = search.trim().toLowerCase();
  return (
    <ViewChrome id="settings" title="Settings">
      <div className="settings-sidebar">
        <input className="field" type="search" aria-label="Find a setting" placeholder="Find a setting" value={search} onChange={(event) => setSearch(event.target.value)} />
        {groups.map((group) => {
          const items = settingsSectionItems().filter((item) => group.ids.includes(item.id) && (!query || item.label.toLowerCase().includes(query) || SETTINGS_SECTIONS.find((entry) => entry.id === item.id)?.blurb.toLowerCase().includes(query)));
          return items.length > 0 && <section key={group.label} className="settings-sidebar-group">
            <h3>{group.label}</h3>
            {items.map((item) => <button type="button" key={item.id} data-key={item.id} className="settings-sidebar-item" aria-current={wb.page === "settings" && settingsSection === item.id ? "page" : undefined}
              onClick={() => { intents.setSettingsSection(item.id); wb.navigate("settings"); }}>{item.icon}<span>{item.label}</span></button>)}
          </section>;
        })}
        {query && !settingsSectionItems().some((item) => item.label.toLowerCase().includes(query) || SETTINGS_SECTIONS.find((entry) => entry.id === item.id)?.blurb.toLowerCase().includes(query)) && <p className="set-hint">No settings found.</p>}
      </div>
    </ViewChrome>
  );
}
