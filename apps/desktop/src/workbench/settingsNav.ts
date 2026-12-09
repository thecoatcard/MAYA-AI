import { intents } from "../lib/sidebar/intents.js";
import type { SettingsSectionId } from "../lib/settings/nav.js";
import type { WorkbenchApi } from "./useWorkbench.js";

/** Deep link: show the Settings page on one section (status bar items, Memory page links, "Manage" buttons). */
export function openSettingsSection(wb: Pick<WorkbenchApi, "navigate">, id: SettingsSectionId) {
  intents.setSettingsSection(id);
  wb.navigate("settings");
}
