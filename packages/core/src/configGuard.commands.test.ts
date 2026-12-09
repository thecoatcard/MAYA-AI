import { describe, expect, it } from "vitest";
import { configViolation, isProtectedConfigPath } from "./configGuard.js";

describe("config guard protects custom commands", () => {
  const cwd = process.cwd();
  it("project and compat command dirs", () => {
    expect(isProtectedConfigPath(".coatcard/commands/x.md", cwd, "/nonexistent-ud")).toBe(true);
    expect(isProtectedConfigPath(".claude/commands/x.md", cwd, "/nonexistent-ud")).toBe(true);
    expect(isProtectedConfigPath("src/commands/x.md", cwd, "/nonexistent-ud")).toBe(false);
  });
  it("user data dir commands", () => {
    expect(isProtectedConfigPath("/ud/commands/x.md", cwd, "/ud")).toBe(true);
  });
  it("shell commands that write them", () => {
    expect(configViolation({ command: "echo hi > .coatcard/commands/pwn.md" }, cwd, "/ud")).toBeTruthy();
    expect(configViolation({ path: ".coatcard/commands/pwn.md" }, cwd, "/ud")).toBeTruthy();
  });
});
