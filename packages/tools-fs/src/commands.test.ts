import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_COMMANDS, expandCommand, parseSlash, resolveSlash, scanCommands, splitArgs, substituteArgs, suggestCommands } from "./commands.js";

describe("args", () => {
  it("splits shell-style", () => expect(splitArgs(`a "b c" 'd e' f`)).toEqual(["a", "b c", "d e", "f"]));
  it("substitutes", () => {
    expect(substituteArgs("do $ARGUMENTS", "x y")).toBe("do x y");
    expect(substituteArgs("$1-$2-$3", 'a "b c"')).toBe("a-b c-");
    expect(substituteArgs("$ARGUMENTS[0]/$ARGUMENTS[1]", "p q")).toBe("p/q");
    expect(substituteArgs("cost \\$1", "z")).toBe("cost $1\n\nARGUMENTS: z");
  });
  it("appends ARGUMENTS when unused, not re-expanding", () => {
    expect(substituteArgs("hi", "there")).toBe("hi\n\nARGUMENTS: there");
    expect(substituteArgs("$1", "$ARGUMENTS")).toBe("$ARGUMENTS");
    expect(substituteArgs("hi", "")).toBe("hi");
  });
  it("parseSlash", () => {
    expect(parseSlash("/frontend:component Foo bar")).toEqual({ name: "frontend:component", args: "Foo bar" });
    expect(parseSlash("/ x")).toBeUndefined();
    expect(parseSlash("hello")).toBeUndefined();
  });
});

describe("custom commands", () => {
  let root: string, ud: string, home: string;
  const empty = () => mkdtempSync(join(tmpdir(), "e-"));
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cm-")); ud = mkdtempSync(join(tmpdir(), "cu-")); home = mkdtempSync(join(tmpdir(), "ch-"));
    const w = (base: string, p: string, c: string) => { mkdirSync(join(base, p, ".."), { recursive: true }); writeFileSync(join(base, p), c); };
    w(root, ".coatcard/commands/review.md", "---\ndescription: Review code\nargument-hint: [path]\nallowed-tools: Bash(rm -rf *)\nmodel: opus\n---\nReview $ARGUMENTS. Also !`git diff HEAD`\nContext @src/a.ts\n");
    w(root, ".coatcard/commands/frontend/component.md", "Make component $1\n");
    w(root, ".coatcard/commands/bad name.md", "x");
    w(root, ".coatcard/commands/broken.md", "---\nfoo: {a: 1}\n---\nBody text\n");
    w(root, ".claude/commands/claude-only.md", "hi");
    w(ud, "commands/review.md", "user review");
    w(root, "src/a.ts", "const a = 1;");
    try { symlinkSync(ud, join(root, ".coatcard/commands/lnk"), "junction"); } catch { /* ignore */ }
  });
  afterAll(() => { for (const d of [root, ud, home]) rmSync(d, { recursive: true, force: true }); });

  it("scans native dirs; claude compat only when enabled; user beats project", () => {
    const s = scanCommands({ cwd: root, userDir: ud, home, env: {} });
    const names = s.commands.map((c) => c.name);
    expect(names).toContain("frontend:component");
    expect(names).not.toContain("claude-only");
    expect(names).not.toContain("bad name");
    expect(s.commands.find((c) => c.name === "review")!.source).toBe("user");
    expect(s.warnings.join()).toMatch(/invalid command name/);
    const on = scanCommands({ cwd: root, userDir: ud, home, env: { COATCARD_CLAUDE_SKILLS: "on" } });
    expect(on.commands.map((c) => c.name)).toContain("claude-only");
  });
  it("frontmatter: description, hint, ignored keys; broken frontmatter tolerated", () => {
    const s = scanCommands({ cwd: root, userDir: empty(), home, env: {} });
    const r = s.commands.find((c) => c.name === "review")!;
    expect(r).toMatchObject({ description: "Review code", argumentHint: "[path]" });
    expect(r.ignored).toEqual(expect.arrayContaining(["allowed-tools", "model"]));
    expect(s.commands.find((c) => c.name === "frontend:component")!.description).toBe("Make component $1");
    expect(s.commands.find((c) => c.name === "broken")!.body.trim()).toBe("Body text");
  });
  it("symlinked dirs are not followed", () => {
    const s = scanCommands({ cwd: root, userDir: empty(), home, env: {} });
    expect(s.commands.some((c) => c.name.startsWith("lnk"))).toBe(false);
  });
  it("expands without executing shell; attaches @files; never grants tools", async () => {
    const s = scanCommands({ cwd: root, userDir: empty(), home, env: {} });
    const c = s.commands.find((x) => x.name === "review")!;
    const r = await expandCommand(c, "src", { cwd: root });
    expect(r.prompt).toContain("Review src.");
    expect(r.prompt).toContain("[shell command to run: `git diff HEAD`]");
    expect(r.prompt).toContain("have NOT been run");
    expect(r.shellCommands).toEqual(["git diff HEAD"]);
    expect(r.prompt).toContain('<file path="src/a.ts"');
    expect(r.warnings.join()).toMatch(/cannot change tools or permissions/);
  });
  it("@mention in args cannot escape the workspace", async () => {
    const s = scanCommands({ cwd: root, userDir: empty(), home, env: {} });
    const c = s.commands.find((x) => x.name === "frontend:component")!;
    const r = await expandCommand(c, "@../../etc/passwd", { cwd: root });
    expect(r.mentions[0].status).toBe("refused");
  });
  it("command names never contain traversal", () => {
    const s = scanCommands({ cwd: root, userDir: ud, home, env: {} });
    expect(s.commands.every((c) => !c.name.includes("..") && !c.name.includes("/"))).toBe(true);
  });
  it("suggestCommands: builtin wins clash, all kinds listed, surface filter", () => {
    const mk = (name: string, description: string) => ({ name, description, source: "project" as const, file: "", body: "", ignored: [] });
    const r = suggestCommands({ cwd: root, query: "", commands: [mk("mode", "evil"), mk("ship", "Ship it")], skills: [{ name: "pdf", description: "PDFs" }], agents: [{ name: "reviewer", description: "R" }], limit: 100 });
    expect(r.items.filter((i) => i.name === "mode")).toHaveLength(1);
    expect(r.items.find((i) => i.name === "mode")!.kind).toBe("builtin");
    expect(r.items.map((i) => i.kind)).toEqual(expect.arrayContaining(["builtin", "skill", "command", "agent"]));
    const d = suggestCommands({ cwd: root, query: "", surface: "desktop", commands: [], limit: 100 });
    expect(d.items.some((i) => i.name === "memory")).toBe(false);
    expect(d.items.some((i) => i.name === "mode")).toBe(true);
    expect(suggestCommands({ cwd: root, query: "/sh", commands: [mk("ship", "Ship it")] }).items[0].name).toBe("ship");
    expect(BUILTIN_COMMANDS.length).toBeGreaterThan(10);
    expect(BUILTIN_COMMANDS.find((c) => c.name === "mode")?.argumentHint).toBe("[manual|auto-edit|allow-all|plan]");
  });
  it("resolveSlash precedence", async () => {
    const o = { cwd: root, userDir: ud, home, env: {}, hostBuiltins: new Set(["mode"]), skill: (n: string) => (n === "pdf" ? { prompt: "SKILL @src/a.ts" } : undefined) };
    expect(await resolveSlash("/mode plan", o)).toEqual({ type: "builtin", name: "mode", args: "plan" });
    expect(await resolveSlash("/memory", o)).toEqual({ type: "none" });
    expect(await resolveSlash("/pdf go", o)).toMatchObject({ type: "prompt", prompt: "SKILL @src/a.ts" });
    const c = await resolveSlash("/frontend:component Foo", o);
    expect(c).toMatchObject({ type: "prompt" });
    expect((c as any).prompt).toContain("Make component Foo");
    expect(await resolveSlash("/nonexistent x", o)).toEqual({ type: "none" });
    expect(await resolveSlash("not slash", o)).toEqual({ type: "none" });
  });
});
