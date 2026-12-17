import { useEffect, useState } from "react";
import { useMotionPref } from "../../hooks/useMotion.js";
import { MOTION_OPTIONS, setMotionPref } from "../../lib/motion.js";
import { prefsStore, usePrefs } from "../../lib/workbench/prefs.js";
import { useApp } from "../../workbench/appContext.js";
import { useWorkbench } from "../../workbench/useWorkbench.js";
import { openSettingsSection } from "../../workbench/settingsNav.js";
import { Group, Row, Segmented, Toggle } from "./ui.js";
import { useOpenStartupGuide } from "../../components/StartupGuide.js";

export function GeneralSection() {
  const prefs = usePrefs();
  const motion = useMotionPref();
  const { ws } = useApp();
  const wb = useWorkbench();
  const openGuide = useOpenStartupGuide();
  const getReducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [osReduced, setOsReduced] = useState(getReducedMotion);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setOsReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return (
    <>
      <Group title="Startup">
        <Row label="Startup guide" hint="Read or listen to a quick introduction to Maya AI.">
          <button type="button" className="btn small" onClick={openGuide}>Open startup guide</button>
        </Row>
        <Row label="When the app opens" hint="Pick where you land. Your layout (side bar and panel sizes) is always remembered.">
          <Segmented value={prefs.startPage} onChange={(startPage) => prefsStore.set({ startPage })} items={[{ id: "last", label: "Where I left off" }, { id: "chat", label: "Always in Chat" }]} label="Startup page" />
        </Row>
        <Row label="Working folder" hint="The app starts in the folder it was launched with (or COATCARD_CWD). Switching folders is remembered in the recent list.">
          <span className="set-value mono" title={ws.workspace?.cwd}>{ws.workspace?.cwd ?? "Loading..."}</span>
          <button type="button" className="btn small" onClick={() => openSettingsSection(wb, "files")}>Change</button>
        </Row>
      </Group>

      <Group title="Notifications">
        <Toggle checked={prefs.notifications} onChange={(v) => prefsStore.set({ notifications: v })} label="Show pop-up notifications" hint="Short messages in the corner. Turn off to keep them only in the bell list in the status bar. Errors always show." />
      </Group>

      <Group title="Panels">
        <Toggle checked={prefs.autoOpenPanel} onChange={(v) => prefsStore.set({ autoOpenPanel: v })} label="Auto-open panel" hint="Show the bottom panel, without taking focus, when the assistant starts a command or a background job. It never opens by itself in narrow windows, and closing it right after it opened stops further automatic opens until you open it yourself." />
        <Toggle checked={prefs.followTask} onChange={(v) => prefsStore.set({ followTask: v })} label="Show the selected task in the right panel" hint="Selecting a task also opens its details beside the page." />
      </Group>

      <Group title="Motion">
        <Segmented value={motion} onChange={setMotionPref} items={MOTION_OPTIONS.map((m) => ({ id: m.id, label: m.label }))} label="Motion" />
        <p className="set-hint">Full plays every animation. Reduced keeps short fades only. Off changes state instantly. Your operating system currently asks for {osReduced ? "reduced motion" : "no motion preference"}; until you choose here, that is what is used.</p>
      </Group>
    </>
  );
}
