import { useFeed } from "../../lib/workbench/feed.js";
import { runningCommands } from "../../lib/workbench/terminal.js";
import type { PanelBadge } from "../registry.js";

export function useTerminalBadge(): PanelBadge | null {
  const n = runningCommands(useFeed((s) => s.term));
  return n ? { count: n, tone: "accent", label: `${n} command${n === 1 ? "" : "s"} running` } : null;
}
