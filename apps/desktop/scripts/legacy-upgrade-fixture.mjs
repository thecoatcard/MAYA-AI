import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_SESSION_ID, LEGACY_SESSION_TEXT } from "../electron/productSmoke.mjs";

export function seedLegacyWorkspace(workspace) {
  const data = join(workspace, ".coatcard");
  mkdirSync(join(data, "sessions"), { recursive: true });
  const when = "2025-01-01T00:00:00.000Z";
  writeFileSync(join(data, "settings.json"), JSON.stringify({ mode: "auto-edit" }), { flag: "wx" });
  writeFileSync(join(data, "sessions", LEGACY_SESSION_ID + ".json"), JSON.stringify({
    id: LEGACY_SESSION_ID, title: LEGACY_SESSION_TEXT, createdAt: when, updatedAt: when,
    history: [{ role: "user", parts: [{ type: "text", text: LEGACY_SESSION_TEXT }] }],
  }), { flag: "wx" });
}
