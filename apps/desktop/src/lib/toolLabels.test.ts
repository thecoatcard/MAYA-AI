import { describe, expect, it } from "vitest";
import { prettify, toolIconKey, toolLabel, toolStepLabel } from "./toolLabels.js";

describe("toolLabel", () => {
  it("maps known tools", () => {
    expect(toolLabel("create_pptx")).toBe("Creating PowerPoint");
    expect(toolLabel("bash")).toBe("Running command");
    expect(toolLabel("gmail_send")).toBe("Sending email");
    expect(toolLabel("gmail_preview")).toBe("Previewing email");
    expect(toolLabel("gmail_draft")).toBe("Saving email draft");
    expect(toolLabel("todo_write")).toBe("Updating plan");
  });
  it("ask_user", () => {
    expect(toolLabel("ask_user")).toBe("Asking you");
    expect(toolIconKey("ask_user")).toBe("ask");
  });
  it("handles prefixes", () => {
    expect(toolLabel("gh_create_pr")).toBe("GitHub: Create pr");
    expect(toolLabel("notion_search")).toBe("Notion: Search");
  });
  it("prettifies unknown and empty", () => {
    expect(toolLabel("fancy_new-tool")).toBe("Fancy new tool");
    expect(prettify("")).toBe("Tool");
    expect(toolLabel(undefined)).toBe("Tool");
  });
  it("icon keys", () => {
    expect(toolIconKey("create_docx")).toBe("doc");
    expect(toolIconKey("gmail_read")).toBe("mail");
    expect(toolIconKey("zzz")).toBe("tool");
  });
});

it("labels announced tool steps without claiming the effect started", () => {
  expect(toolStepLabel("bash")).toBe("Command step");
  expect(toolStepLabel("gmail_send")).toBe("Email send step");
  expect(toolStepLabel("edit_file")).toBe("Edit file step");
});
