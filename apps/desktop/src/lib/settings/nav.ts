/**
 * Settings navigation (pure, unit tested). The Settings page shows ONE section at a time. Who offers the section list:
 *   - the Settings side bar when it is on screen (wide window, side bar visible),
 *   - otherwise the page itself (a left list, or a strip of tabs when the page is narrow).
 * Exactly one of the two is ever visible, so there is never a duplicate navigation.
 */
export const SETTINGS_SECTIONS = [
  { id: "general", label: "General", blurb: "Startup, notifications and motion." },
  { id: "appearance", label: "Appearance", blurb: "Theme and layout." },
  { id: "voice", label: "Live Voice", blurb: "Check availability and enable voice on this device." },
  { id: "connections", label: "Plugin Marketplace", blurb: "Discover, connect, and manage apps powered by Composio." },
  { id: "files", label: "Files and working folder", blurb: "The folder the assistant works in." },
  { id: "agents", label: "Agents and permissions", blurb: "Default permission mode and extensions." },
  { id: "data", label: "Memory and data", blurb: "Memory, conversations and project notes." },
  { id: "privacy", label: "Privacy and security", blurb: "What leaves this computer and how keys are kept." },
  { id: "shortcuts", label: "Shortcuts", blurb: "Keyboard shortcuts." },
  { id: "updates", label: "Updates", blurb: "Version, downloads and release notes." },
  { id: "about", label: "About", blurb: "Version and links." },
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];
export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "general";
export const SETTINGS_SECTION_IDS: readonly SettingsSectionId[] = SETTINGS_SECTIONS.map((s) => s.id);

export const isSettingsSection = (v: unknown): v is SettingsSectionId => typeof v === "string" && (SETTINGS_SECTION_IDS as readonly string[]).includes(v);
/** Unknown values (stale links, old layouts) fall back to the default section. */
export const resolveSection = (v: unknown): SettingsSectionId => (isSettingsSection(v) ? v : DEFAULT_SETTINGS_SECTION);
export const sectionLabel = (id: SettingsSectionId): string => SETTINGS_SECTIONS.find((s) => s.id === id)!.label;

/** Where the section list lives right now. */
export type NavPlace = "side-bar" | "page";
export function navPlace(o: { narrow: boolean; sideBarShown: boolean }): NavPlace {
  return !o.narrow && o.sideBarShown ? "side-bar" : "page";
}

/** Arrow / Home / End movement inside the in-page list. */
export function stepSection(cur: SettingsSectionId, key: string): SettingsSectionId | null {
  const i = SETTINGS_SECTION_IDS.indexOf(cur);
  const n = SETTINGS_SECTION_IDS.length;
  const to = key === "ArrowDown" || key === "ArrowRight" ? (i + 1) % n : key === "ArrowUp" || key === "ArrowLeft" ? (i - 1 + n) % n : key === "Home" ? 0 : key === "End" ? n - 1 : -1;
  return to < 0 ? null : SETTINGS_SECTION_IDS[to]!;
}
