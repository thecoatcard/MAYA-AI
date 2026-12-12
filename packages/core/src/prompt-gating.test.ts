import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "./prompt.js";
import { modeNoteFor } from "./modes.js";

describe("PR b: Tool-Derived Guidance Gating & Persona", () => {
  it("includeEmailGuidance defaults to false and EMAIL_GUIDANCE (gmail_preview) tracks registered gmail_* tools", () => {
    const defaultPrompt = buildSystemPrompt({ cwd: "/repo" });
    expect(defaultPrompt).not.toContain("gmail_preview");

    const explicitOff = buildSystemPrompt({ cwd: "/repo", includeEmailGuidance: false });
    expect(explicitOff).not.toContain("gmail_preview");

    const explicitOn = buildSystemPrompt({ cwd: "/repo", includeEmailGuidance: true });
    expect(explicitOn).toContain("gmail_preview");

    const viaToolNamesOn = buildSystemPrompt({ cwd: "/repo", toolNames: ["read_file", "gmail_send"] });
    expect(viaToolNamesOn).toContain("gmail_preview");

    const viaToolNamesOff = buildSystemPrompt({ cwd: "/repo", toolNames: ["read_file", "web_search"] });
    expect(viaToolNamesOff).not.toContain("gmail_preview");
  });

  it("Composio modeNote text tracks composio_* tool registration", () => {
    const withComposio = modeNoteFor("auto-edit", { hasComposio: true });
    const withoutComposio = modeNoteFor("auto-edit", { hasComposio: false });
    expect(withComposio).toContain("Composio actions run automatically");
    expect(withoutComposio).not.toContain("Composio");
  });

  it("Default persona scopes concise to chat replies", () => {
    const sys = buildSystemPrompt({ cwd: "/repo" });
    expect(sys).toContain("keep chat replies concise; make document bodies thorough");
  });
});
