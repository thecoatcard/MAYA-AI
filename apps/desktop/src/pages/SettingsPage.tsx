import { useEffect, useRef, type KeyboardEvent } from "react";
import { PageShell } from "../components/PageShell.js";
import { intents, useIntents } from "../lib/sidebar/intents.js";
import { SETTINGS_SECTIONS, navPlace, sectionLabel, stepSection, type SettingsSectionId } from "../lib/settings/nav.js";
import { useWorkbench } from "../workbench/useWorkbench.js";
import { Select } from "../ui/index.js";
import { UpdatesSection } from "./settings/UpdatesSection.js";
import { GeneralSection } from "./settings/GeneralSection.js";
import { AppearanceSection } from "./settings/AppearanceSection.js";
import { ConnectionsSection, LiveVoiceSection, type ModelDraft } from "./settings/ConnectionsSection.js";
import { AboutSection, AgentsSection, DataSection, FilesSection, PrivacySection, ShortcutsSection } from "./settings/OtherSections.js";

const BODY: Record<SettingsSectionId, () => React.ReactNode> = {
  general: () => <GeneralSection />, appearance: () => <AppearanceSection />, voice: () => <LiveVoiceSection />, connections: () => <ConnectionsSection />, files: () => <FilesSection />,
  agents: () => <AgentsSection />, data: () => <DataSection />, privacy: () => <PrivacySection />, shortcuts: () => <ShortcutsSection />, updates: () => <UpdatesSection />, about: () => <AboutSection />,
};

/**
 * Settings page: one section at a time. The section list is the Settings side bar while that is on screen; when it is hidden
 * (or the window is narrow and the side bar is a drawer) the page shows the same list itself, so there is never a duplicate.
 */
export function SettingsPage() {
  const { settingsSection: section } = useIntents();
  const wb = useWorkbench();
  const place = navPlace({ narrow: wb.narrow, sideBarShown: wb.sideBarShown });
  const body = useRef<HTMLDivElement>(null);
  const modelDraft = useRef<ModelDraft>({});
  const first = useRef(true);
  // a different section starts at the top
  useEffect(() => { if (first.current) { first.current = false; return; } body.current?.closest<HTMLElement>(".page-body")?.scrollTo({ top: 0 }); }, [section]);

  const onNavKey = (e: KeyboardEvent<HTMLElement>) => {
    const n = stepSection(section, e.key);
    if (!n) return;
    e.preventDefault();
    const nav = e.currentTarget; // not available inside the callback below
    intents.setSettingsSection(n);
    requestAnimationFrame(() => nav.querySelector<HTMLElement>(`[data-section="${n}"]`)?.focus());
  };
  const meta = SETTINGS_SECTIONS.find((s) => s.id === section)!;
  return (
    <PageShell title="Settings">
      <div className="set-wrap" data-nav={place}>
       <div className={`set-layout${place === "page" ? " with-nav" : ""}`}>
        {place === "page" && (
          <>
            <nav className="set-nav" aria-label="Settings sections" onKeyDown={onNavKey}>
              {SETTINGS_SECTIONS.map((s) => (
                <button key={s.id} type="button" data-section={s.id} className={`set-nav-item${s.id === section ? " on" : ""}`} aria-current={s.id === section ? "page" : undefined} tabIndex={s.id === section ? 0 : -1} onClick={() => intents.setSettingsSection(s.id)}>{s.label}</button>
              ))}
            </nav>
            <label className="set-nav-select" htmlFor="settings-section-select">Settings section</label>
            <Select id="settings-section-select" wrapperClassName="set-nav-select" aria-label="Settings section" value={section} onChange={(e) => intents.setSettingsSection(e.target.value as SettingsSectionId)}>
              {SETTINGS_SECTIONS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </Select>
          </>
        )}
        <div className="set-content" ref={body}>
          <header className="set-head"><h2 id="set-title">{sectionLabel(section)}</h2><p className="muted">{meta.blurb}</p></header>
          <div className="set-body" role="region" aria-labelledby="set-title" data-section-body={section} key={section}>{section === 'connections' ? <ConnectionsSection modelDraft={modelDraft} /> : BODY[section]()}</div>
        </div>
       </div>
      </div>
    </PageShell>
  );
}
