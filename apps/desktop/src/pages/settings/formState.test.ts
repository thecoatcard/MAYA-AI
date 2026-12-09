import { describe, expect, it } from "vitest";
import { hasUnsavedChanges } from "./formState.js";

describe("settings form state", () => {
  it("marks forms dirty when any editable value changes", () => {
    const saved = { provider: "gmail", user: "person@example.com" };
    expect(hasUnsavedChanges(saved, saved)).toBe(false);
    expect(hasUnsavedChanges({ ...saved, user: "other@example.com" }, saved)).toBe(true);
  });

  it("returns only a boolean, never the edited field value", () => {
    const result = hasUnsavedChanges({ token: "changed" }, { token: "" });
    expect(result).toBe(true);
    expect(typeof result).toBe("boolean");
  });
});
