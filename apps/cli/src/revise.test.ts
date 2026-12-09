import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { LineReader, formatPermission, guessScope, nextTheme, parsePermissionInput } from "./prompt.js";

const fake = () => Object.assign(new EventEmitter(), { setPrompt() {}, prompt() {} });

describe("approval prompt: revise / theme", () => {
  const t = { name: "gmail_send", risk: "external" };
  it("offers (r)evise and (t)heme only when enabled; old text unchanged otherwise", () => {
    expect(formatPermission(t, {}, false)).not.toMatch(/revise|theme/);
    const x = formatPermission(t, {}, false, { revise: true, themes: true });
    expect(x).toContain("(r)evise");
    expect(x).toContain("(t)heme");
    expect(formatPermission(t, {}, false, { revise: true })).not.toContain("(t)heme");
  });
  it("parsePermissionInput", () => {
    const o = { revise: true, themes: true };
    expect(parsePermissionInput("r", o)).toBe("revise");
    expect(parsePermissionInput(" Revise ", o)).toBe("revise");
    expect(parsePermissionInput("T", o)).toBe("theme");
    expect(parsePermissionInput("y")).toBe("allow");
    expect(parsePermissionInput("yes", o)).toBe("allow");
    expect(parsePermissionInput("a", o)).toBe("allow-always");
    expect(parsePermissionInput("n", o)).toBe("deny");
    expect(parsePermissionInput("r")).toBe("deny"); // not offered => denial
    expect(parsePermissionInput("t")).toBe("deny");
    expect(parsePermissionInput("")).toBe("deny");
  });
  it("nextTheme cycles from the effective theme (format default when unset)", () => {
    expect(nextTheme("indigo")).toBe("emerald");
    expect(nextTheme("sunset")).toBe("indigo");
    expect(nextTheme(undefined, "professional")).toBe("sunset"); // slate -> sunset
    expect(nextTheme(undefined, "custom")).toBe("emerald");
    expect(nextTheme("#abc")).toBe("indigo");
  });
  it("guessScope: pure styling => design, otherwise both", () => {
    expect(guessScope("use the emerald theme")).toBe("design");
    expect(guessScope("make it more casual and use emerald theme")).toBe("both");
    expect(guessScope("make it shorter")).toBe("both");
  });
  it("closed stdin while asking what to change yields null (cancel => deny)", async () => {
    const rl = fake(); const r = new LineReader(rl);
    const p = r.read("change> ");
    rl.emit("close");
    expect(await p).toBeNull();
  });
});
