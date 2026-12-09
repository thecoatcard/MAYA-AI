import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ActivityIcon, BrainIcon, FileIcon, GearIcon, PuzzleIcon, TasksIcon } from "../components/Icons.js";
import { Tooltip } from "../ui/index.js";
import type { Page } from "../lib/types.js";
import type { ActivityBadges } from "../lib/layout/badges.js";
import { ChatIcon } from "./icons.js";

export interface ActivityDef { id: Page; label: string; icon: ReactNode }
export const ACTIVITIES: ActivityDef[] = [
  { id: "chat", label: "Chat", icon: <ChatIcon size={20} /> },
  { id: "tasks", label: "Tasks", icon: <TasksIcon size={20} /> },
  { id: "artifacts", label: "Artifacts", icon: <FileIcon size={20} /> },
  { id: "memory", label: "Memory", icon: <BrainIcon size={20} /> },
  { id: "extensions", label: "Extensions", icon: <PuzzleIcon size={20} /> },
  { id: "activity", label: "Activity", icon: <ActivityIcon size={20} /> },
  { id: "settings", label: "Settings", icon: <GearIcon size={20} /> },
];
/** Ctrl+Alt+1..7 in this order; Settings also Ctrl+, */
export const activityShortcut = (id: Page) => (id === "settings" ? "Ctrl+," : `Ctrl+Alt+${ACTIVITIES.findIndex((a) => a.id === id) + 1}`);

/**
 * Slim icon rail (20px icons). One toolbar with a roving tabindex (Arrow Up/Down, Home, End across all items). The first six items sit in a scrolling
 * list so a short or zoomed window never hides one (UI-010); Settings is pinned below it. The active item is marked by CSS only (accent bar and icon).
 */
export function ActivityBar({ page, onActivate, badges }: { page: Page; onActivate: (p: Page) => void; badges: ActivityBadges }) {
  const stack = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<Page>(page);
  const [seen, setSeen] = useState<Page>(page);
  if (seen !== page) { setSeen(page); setFocus(page); } // the roving tab stop follows the active activity
  const idx = Math.max(0, ACTIVITIES.findIndex((a) => a.id === focus));
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = e.key === "ArrowDown" ? idx + 1 : e.key === "ArrowUp" ? idx - 1 : e.key === "Home" ? 0 : e.key === "End" ? ACTIVITIES.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const n = (to + ACTIVITIES.length) % ACTIVITIES.length;
    setFocus(ACTIVITIES[n]!.id);
    stack.current?.querySelectorAll<HTMLElement>(".ab-item")[n]?.focus();
  };
  const item = (a: ActivityDef) => {
    const b = badges[a.id];
    return (
      <Tooltip key={a.id} side="right" label={a.label} shortcut={activityShortcut(a.id).split("+")}>
        <button className={`ab-item${page === a.id ? " active" : ""}`} data-activity={a.id}
          aria-label={b?.count ? `${a.label}, ${b.label}` : a.label} aria-current={page === a.id ? "page" : undefined} aria-keyshortcuts={activityShortcut(a.id)}
          tabIndex={a.id === focus ? 0 : -1} onFocus={() => setFocus(a.id)} onClick={() => onActivate(a.id)}>
          {a.icon}
          {b?.count ? <span className={`ab-badge${b.warn ? " warn" : ""}`} role="status" aria-label={b.label}>{b.count}</span> : null}
        </button>
      </Tooltip>
    );
  };
  return (
    <nav className="activity-bar" aria-label="Activity bar" data-pane="activity-bar">
      <div className="ab-stack" ref={stack} role="toolbar" aria-orientation="vertical" aria-label="Activities" onKeyDown={onKey}>
        <div className="ab-list">{ACTIVITIES.filter((a) => a.id !== "settings").map(item)}</div>
        <div className="ab-foot">{ACTIVITIES.filter((a) => a.id === "settings").map(item)}</div>
      </div>
    </nav>
  );
}
