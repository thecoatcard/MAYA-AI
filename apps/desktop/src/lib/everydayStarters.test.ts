import { describe, expect, it } from "vitest";
import { chooseEverydayStarter, everydayStarterOptions } from "./everydayStarters.js";

describe("everyday starter drafts", () => {
  it("lists the four reviewed daily prompts in impact order without handing out actions", () => {
    const catalog = everydayStarterOptions();
    expect(catalog.map(({ id }) => id)).toEqual(["notes-checklist", "weekly-brief", "follow-up-draft", "file-preview"]);
    expect(catalog.every((entry) => Object.keys(entry).sort().join() === "id,title")).toBe(true);
    catalog.reverse();
    expect(everydayStarterOptions().at(0)?.id).toBe("notes-checklist");
  });

  it.each([
    ["notes-checklist", /notes I provide/],
    ["weekly-brief", /only the updates I provide/],
    ["follow-up-draft", /only the meeting notes I provide/],
    ["file-preview", /only the filenames or descriptions I provide/],
  ])("fills a chat-only, explicitly scoped draft for %s", (id, source) => {
    const result = chooseEverydayStarter(id, "");
    expect(result).toEqual({ status: "filled", draft: expect.stringMatching(source) });
    expect(result).toEqual({ status: "filled", draft: expect.stringMatching(/(?:in chat only|only.*in chat|in chat)/i) });
    expect(Object.keys(result).sort()).toEqual(["draft", "status"]);
  });

  it.each(["current unsent notes\n", " ", "\t"])("never replaces an existing draft", (existing) => {
    expect(chooseEverydayStarter("weekly-brief", existing)).toEqual({ status: "draft-exists" });
  });

  it.each([null, {}, "file-preview\n", "unknown", "/start", "@workspace"])("rejects other requests: %j", (id) => {
    expect(chooseEverydayStarter(id, "")).toEqual({ status: "unknown" });
  });
});
