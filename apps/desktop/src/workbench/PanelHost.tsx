import { useLayoutEffect, useRef } from "react";
import { layoutStore } from "../lib/layout/store.js";
import { useLayout } from "../lib/layout/useLayout.js";
import type { ZoneId } from "../lib/layout/schema.js";
import { CloseIcon, MaximizeIcon, RestoreIcon } from "../components/Icons.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { IconButton, Tabs } from "../ui/index.js";
import { Slot, usePanelViews, type PanelView } from "./registry.js";
import "./panels/bottomPanels.css";
import "./panels/workbenchDepth.css";

const bodyId = (zone: string) => `pbody-${zone}`;

/** Count badge after a tab label. The hook lives here so each view keeps a stable hook order (the component is keyed by view id). */
function TabBadge({ view }: { view: PanelView }) {
  const badge = view.useBadge?.() ?? null;
  if (!badge || badge.count <= 0) return null;
  return <span className={`panel-badge ${badge.tone ?? "accent"}`} role="img" aria-label={badge.label}>{badge.count > 99 ? "99+" : badge.count}</span>;
}

/**
 * Content of the right / bottom panel: a 32px header with the Tabs primitive (dense, underline, roving tabindex, per-tab badges), the maximise
 * toggle (bottom panel) and the close button, then the active view. Only the active view is mounted, so the tabs are `panelless` and the one body
 * is the shared tabpanel. The active tab, size, visibility and maximised flag live in the layout store.
 */
export function PanelHost({ zone, title }: { zone: Extract<ZoneId, "rightPanel" | "bottomPanel">; title: string }) {
  const views = usePanelViews(zone);
  const z = useLayout().zones[zone];
  const active = views.find((v) => v.id === z.active) ?? views[0];
  const strip = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const ownedFocus = useRef(false);
  useLayoutEffect(() => {
    if (z.visible) return () => { ownedFocus.current ||= !!host.current?.contains(document.activeElement); };
    if (!ownedFocus.current) return;
    ownedFocus.current = false;
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && !host.current?.contains(focused)) return;
      const editor = document.querySelector<HTMLElement>('[data-pane="editor"]');
      if (editor && !editor.closest("[inert]")) editor.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [z.visible]);
  // stable hook for tests and focus helpers: every tab carries data-tab="<view id>"
  useLayoutEffect(() => {
    strip.current?.querySelectorAll<HTMLElement>('[role="tab"]').forEach((el, i) => { const v = views[i]; if (v) el.dataset.tab = v.id; });
  });
  const maxable = zone === "bottomPanel";
  return (
    <div ref={host} className="panel-host" data-zone-host={zone}>
      <div className="panel-head">
        <div ref={strip} className="panel-tabs">
          {views.length === 0 ? <span className="panel-title">{title}</span> : (
            <Tabs dense panelless label={`${title} views`} value={active?.id} onChange={(id) => layoutStore.setZone(zone, { active: id })}
              items={views.map((v) => ({ id: v.id, label: v.title, badge: <TabBadge view={v} /> }))} />
          )}
        </div>
        <div className="panel-actions">
          {maxable && (
            <IconButton size="sm" pressed={z.maximized} aria-label={z.maximized ? "Restore panel size" : "Maximize panel"} icon={z.maximized ? <RestoreIcon size={14} /> : <MaximizeIcon size={14} />}
              onClick={() => layoutStore.setZone(zone, { maximized: !z.maximized, visible: true })} />
          )}
          <IconButton size="sm" aria-label={`Close ${title}`} icon={<CloseIcon size={14} />} onClick={() => {
            ownedFocus.current = !!host.current?.contains(document.activeElement);
            layoutStore.setZone(zone, { visible: false });
          }} />
        </div>
      </div>
      <div className="panel-body" id={bodyId(zone)} role="tabpanel" tabIndex={-1} aria-label={active ? `${active.title}` : title} data-active-tab={active?.id}>
        {active ? <ErrorBoundary key={`${zone}:${active.id}`} scope="zone" name={`${active.title} panel`} resetKey={`${zone}:${active.id}`}><Slot key={active.id} render={active.render} /></ErrorBoundary> : <p className="empty-note" data-testid="panel-placeholder">Nothing here yet. Views that live in this panel will appear here.</p>}
      </div>
    </div>
  );
}
