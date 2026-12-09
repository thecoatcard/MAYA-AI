import { ThemePicker } from "../../components/ThemePicker.js";
import { resetLayout } from "../../lib/layout/commands.js";
import { Group } from "./ui.js";

export function AppearanceSection() {
  return (
    <>
      <Group title="Theme" hint="Pick a built-in theme, follow your system, or import your own. Hover or focus a card to preview it.">
        <ThemePicker />
      </Group>
      <Group title="Layout">
        <div className="tp-actions"><button type="button" className="btn small" onClick={resetLayout}>Reset layout</button><span className="muted small">Restores the default side bar, panel sizes and visibility.</span></div>
      </Group>
    </>
  );
}
