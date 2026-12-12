import { useEffect } from "react";
import { useIntents } from "../lib/sidebar/intents.js";
import { PageShell, RefreshButton } from "../components/PageShell.js";
import { useRequest } from "../hooks/useTransport.js";
import type { AgentsList, McpList, SkillsList } from "../lib/extensions.js";
import { SkillsTab } from "./extensions/SkillsTab.js";
import { McpTab } from "./extensions/McpTab.js";
import { AgentsTab } from "./extensions/AgentsTab.js";

type Tab = "skills" | "mcp" | "agents";
const STORE = "coatcard.extensions.tab";
const initialTab = (): Tab => {
  try { const v = localStorage.getItem(STORE); if (v === "skills" || v === "mcp" || v === "agents") return v; } catch { /* storage unavailable */ }
  return "skills";
};

/** Skills, MCP servers and custom agents behind one sidebar item. */
export function ExtensionsPage({ onRunAgent }: { onRunAgent: (prompt: string) => Promise<string | null> }) {
  const { extTab } = useIntents();
  const tab: Tab = extTab?.tab ?? initialTab();
  const skills = useRequest<SkillsList>("skills.list", { refresh: true }, [], tab === "skills");
  // Agent creation uses the active MCP tool list, so load it for either relevant tab.
  const mcp = useRequest<McpList>("mcp.list", { refresh: true }, [], tab === "mcp" || tab === "agents");
  const agents = useRequest<AgentsList>("agents.list", { refresh: true }, [], tab === "agents");
  useEffect(() => { if (extTab) { try { localStorage.setItem(STORE, extTab.tab); } catch { /* storage unavailable */ } } }, [extTab]);
  const reloadAll = () => { skills.reload(); mcp.reload(); agents.reload(); };

  return (
    <PageShell title="Extensions" wide subtitle="Teach the assistant new skills, connect tool servers and define helper agents. Nothing from a project runs until you approve it."
      actions={<RefreshButton onClick={reloadAll} />}>
      <div>
        {tab === "skills" && <SkillsTab r={skills} onChanged={skills.reload} />}
        {tab === "mcp" && <McpTab r={mcp} onChanged={mcp.reload} />}
        {tab === "agents" && <AgentsTab r={agents} mcp={mcp} onChanged={agents.reload} onRun={onRunAgent} />}
      </div>
    </PageShell>
  );
}
