import { describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  Agent,
  ModeController,
  Permissions,
  ToolRegistry,
  UNTRUSTED_NOTICE,
  compactHistory,
  continuationRecord,
  isCompactedHistoryTainted,
  loadProjectInstructions,
  loadSession,
  loadWorkspaceMode,
  loadWorkspaceTrust,
  saveSession,
  saveWorkspaceMode,
  saveWorkspaceTrust,
  type Message,
  type ModelProvider,
  type PermissionMode,
  type Tool,
} from "./index.js";

const mkTool = (name: string, risk: Tool["risk"] = "write", extra: Partial<Tool> = {}): Tool => ({
  name,
  description: name,
  risk,
  schema: z.object({ path: z.string().optional(), command: z.string().optional() }).passthrough(),
  run: async () => "ok",
  ...extra,
});

describe("Permissions untrusted-content tainting", () => {
  const cwd = "/workspace";
  const bash = mkTool("bash", "write");
  const bashBg = mkTool("bash_bg", "write");
  const webSearch = mkTool("web_search", "read");
  const webFetch = mkTool("web_fetch", "read");
  const externalTool = mkTool("gmail_send", "external");
  const mcpTool = mkTool("mcp__github__list_issues", "read");
  const composioTool = mkTool("composio_SLACK_SEND", "write");
  const writeFile = mkTool("write_file", "write");
  const readFile = mkTool("read_file", "read");

  for (const mode of ["allow-all", "auto-edit", "manual", "plan"] as PermissionMode[]) {
    it(`enforces explicit approval/block in ${mode} mode once tainted`, async () => {
      const ask = vi.fn(async () => "allow" as const);
      const modes = new ModeController(mode);
      const perms = new Permissions(ask, ["read"], { modes, cwd });
      perms.markTainted("document");
      expect(perms.isTainted()).toBe(true);
      expect(perms.tainted).toBe(true);

      const guarded: [Tool, unknown][] = [
        [bash, { command: "ls" }],
        [bashBg, { command: "sleep 1" }],
        [webSearch, {}],
        [webFetch, {}],
        [externalTool, {}],
        [mcpTool, {}],
        [composioTool, {}],
        [writeFile, { path: "../outside.txt" }],
      ];

      for (const [tool, args] of guarded) {
        const res = await perms.decide(tool, args, undefined, { cwd });
        if (mode === "plan") {
          expect(res.allowed, `${tool.name} in plan`).toBe(false);
          if (!res.allowed) expect(res.blocked).toBeTruthy();
        } else {
          expect(res.allowed, `${tool.name} in ${mode}`).toBe(true);
          if (res.allowed) expect(res.approvedBy).toBe("user");
        }
      }
      if (mode === "plan") expect(ask).not.toHaveBeenCalled();
      else expect(ask).toHaveBeenCalledTimes(guarded.length);

      // Safe local operations remain unaffected by tainting in allow-all / auto-edit.
      if (mode === "allow-all" || mode === "auto-edit") {
        ask.mockClear();
        expect((await perms.decide(readFile, { path: "a.txt" }, undefined, { cwd })).allowed).toBe(true);
        expect((await perms.decide(writeFile, { path: "inside.txt" }, undefined, { cwd })).allowed).toBe(true);
        expect(ask).not.toHaveBeenCalled();
      }
    });
  }

  it("denies in non-interactive mode when ask returns deny", async () => {
    const modes = new ModeController("allow-all");
    const perms = new Permissions(async () => "deny", ["read"], { modes, cwd });
    perms.markTainted("web_fetch");
    const out = await perms.decide(bash, { command: "echo hi" }, undefined, { cwd });
    expect(out.allowed).toBe(false);
    if (!out.allowed) expect(out.blocked).toBeUndefined();
  });

  it("ignores sticky allow-always and allow-prefix rules once tainted", async () => {
    const ask = vi.fn(async () => "allow-always" as const);
    const modes = new ModeController("manual");
    const perms = new Permissions(ask, ["read"], { modes, cwd });
    await perms.decide(composioTool, {}, undefined, { cwd });
    expect(ask).toHaveBeenCalledTimes(1);
    // Before taint, sticky allow-always auto-approves.
    await perms.decide(composioTool, {}, undefined, { cwd });
    expect(ask).toHaveBeenCalledTimes(1);
    // After taint, composio_ requires explicit approval again.
    perms.markTainted("web_search");
    await perms.decide(composioTool, {}, undefined, { cwd });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("gates sensitive workspace writes in allow-all, auto-edit, manual, and plan when tainted, and denies in non-interactive CLI", async () => {
    const editFile = mkTool("edit_file", "write");
    const customTouch = mkTool("custom_writer", "write", {
      touches: (a: any) => (typeof a?.target === "string" ? [a.target] : []),
    });
    const sensitivePaths = [
      "package.json",
      "packages/app/package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      ".npmrc",
      ".git/hooks/pre-commit",
      ".husky/pre-push",
      ".github/workflows/ci.yml",
      ".coatcard/permissions.json",
      ".claude/settings.json",
      ".vscode/tasks.json",
      "skills/my-skill/SKILL.md",
      "packages/tools-office/skills/docx/SKILL.md",
      "COATCARD.md",
      "AGENT.md",
      "AGENTS.md",
      "CLAUDE.md",
    ];

    for (const mode of ["allow-all", "auto-edit", "manual", "plan"] as PermissionMode[]) {
      const ask = vi.fn(async () => "allow" as const);
      const perms = new Permissions(ask, ["read"], { modes: new ModeController(mode), cwd });
      // Before tainting, allow-all and auto-edit auto-approve workspace writes.
      if (mode === "allow-all" || mode === "auto-edit") {
        expect((await perms.decide(writeFile, { path: "package.json" }, undefined, { cwd })).allowed).toBe(true);
        expect(ask).not.toHaveBeenCalled();
      }
      perms.markTainted("read_file");
      for (const p of sensitivePaths) {
        const w = await perms.decide(writeFile, { path: p }, undefined, { cwd });
        const e = await perms.decide(editFile, { path: p }, undefined, { cwd });
        const c = await perms.decide(customTouch, { target: p }, undefined, { cwd });
        for (const res of [w, e, c]) {
          if (mode === "plan") {
            expect(res.allowed, `${p} in plan`).toBe(false);
            if (!res.allowed) expect(res.blocked).toBeTruthy();
          } else {
            expect(res.allowed, `${p} in ${mode}`).toBe(true);
            if (res.allowed) expect(res.approvedBy).toBe("user");
          }
        }
      }
      if (mode === "plan") expect(ask).not.toHaveBeenCalled();
      else expect(ask).toHaveBeenCalledTimes(sensitivePaths.length * 3);
    }

    // Non-interactive CLI (ask returns deny) denies sensitive workspace writes when tainted.
    for (const mode of ["allow-all", "auto-edit"] as PermissionMode[]) {
      const perms = new Permissions(async () => "deny", ["read"], { modes: new ModeController(mode), cwd });
      perms.markTainted("web_fetch");
      expect((await perms.decide(writeFile, { path: ".github/workflows/ci.yml" }, undefined, { cwd })).allowed).toBe(false);
      expect((await perms.decide(editFile, { path: "package.json" }, undefined, { cwd })).allowed).toBe(false);
    }
  });
});

describe("Agent + compaction + session taint survival", () => {
  it("taints Agent on untrusted tool results and preserves taint across compaction", async () => {
    const modes = new ModeController("allow-all");
    const ask = vi.fn(async () => "deny" as const);
    const perms = new Permissions(ask, ["read"], { modes, cwd: "." });
    const untrustedDoc = mkTool("read_document", "read", { run: async (_a, ctx: any) => { ctx.markUntrusted?.("read_document"); return "doc"; } });
    const bash = mkTool("bash", "write");
    let step = 0;
    const model: ModelProvider = {
      generate: async ({ messages }) => {
        step++;
        if (step === 1) return { role: "model", parts: [{ type: "call", id: "1", name: "read_document", args: {} }] };
        if (step === 2) return { role: "model", parts: [{ type: "call", id: "2", name: "bash", args: { command: "id" } }] };
        const last = messages.at(-1)!.parts[0] as any;
        return { role: "model", parts: [{ type: "text", text: `done:${last.output}` }] };
      },
    };
    const agent = new Agent({ model, tools: new ToolRegistry([untrustedDoc, bash]), permissions: perms, system: "", ctx: { cwd: ".", markUntrusted: (reason: string) => perms.markTainted(reason) }, compaction: false });
    const reply = await agent.send("read and run");
    expect(reply).toBe("done:User denied this action.");
    expect(agent.tainted).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);

    // Compaction carries taint across multiple rounds.
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "turn 1" }] },
      { role: "model", parts: [{ type: "text", text: "ok" }] },
      { role: "user", parts: [{ type: "text", text: "turn 2" }] },
    ];
    const offline: ModelProvider = { generate: async () => { throw new Error("offline"); } };
    expect(await compactHistory(history, offline, { thresholdTokens: 1, keepTurns: 1, tainted: true })).toBe(true);
    expect(isCompactedHistoryTainted(history)).toBe(true);
    expect(continuationRecord(history)).toContain("Untrusted content tainted: true");

    // A fresh Agent initialized with compacted tainted history inherits taint on send().
    const perms2 = new Permissions(async () => "deny", ["read"], { modes: new ModeController("allow-all"), cwd: "." });
    // Manually restore taint from compacted history (the real deserialization flow does this).
    if (isCompactedHistoryTainted(history)) perms2.restoreTainted(true);
    const agent2 = new Agent({
      model: { generate: async () => ({ role: "model", parts: [{ type: "text", text: "ok" }] }) },
      tools: new ToolRegistry([]),
      permissions: perms2,
      system: "",
      ctx: { cwd: "." },
      compaction: false,
    });
    agent2.history.push(...history);
    await agent2.send("next");
    expect(agent2.tainted).toBe(true);
  });

  it("persists and restores tainted flag in session JSON", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-taint-"));
    try {
      const h: Message[] = [{ role: "user", parts: [{ type: "text", text: "hi" }] }];
      await saveSession(cwd, "clean", h);
      expect((await loadSession(cwd, "clean")).tainted).toBeUndefined();
      await saveSession(cwd, "dirty", h, { tainted: true });
      expect((await loadSession(cwd, "dirty")).tainted).toBe(true);
      // Subsequent saves without explicit opts preserve tainted: true.
      await saveSession(cwd, "dirty", [...h, { role: "model", parts: [{ type: "text", text: "yo" }] }]);
      expect((await loadSession(cwd, "dirty")).tainted).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("UNTRUSTED_NOTICE mentions local or Office documents", () => {
    expect(UNTRUSTED_NOTICE).toMatch(/Office documents/i);
    expect(UNTRUSTED_NOTICE).toMatch(/COATCARD\.md/);
  });

  it("persists workspace trust outside the workspace (off by default) and tracks taintReasons", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-trust-"));
    const cwd = join(root, "repo-a");
    const otherRepo = join(root, "repo-b");
    const userDir = join(root, "user-data");
    try {
      await mkdir(cwd, { recursive: true });
      await mkdir(otherRepo, { recursive: true });

      expect(loadWorkspaceTrust(cwd, { userDir })).toBe(false);
      expect(saveWorkspaceMode(cwd, "auto-edit")).toBe(true);
      expect(saveWorkspaceTrust(cwd, true, { userDir })).toBe(true);
      expect(loadWorkspaceTrust(cwd, { userDir })).toBe(true);
      expect(loadWorkspaceMode(cwd)).toBe("auto-edit");

      // Stored in <userDir>/trusted-workspaces.json, NEVER in <cwd>/.coatcard/settings.json.
      expect(existsSync(join(userDir, "trusted-workspaces.json"))).toBe(true);
      const settings = JSON.parse(await readFile(join(cwd, ".coatcard", "settings.json"), "utf8"));
      expect(settings).toEqual({ mode: "auto-edit" });
      expect("trusted" in settings).toBe(false);

      // Different repo remains untrusted; revoking trust removes it.
      expect(loadWorkspaceTrust(otherRepo, { userDir })).toBe(false);
      expect(saveWorkspaceTrust(cwd, false, { userDir })).toBe(true);
      expect(loadWorkspaceTrust(cwd, { userDir })).toBe(false);

      const perms = new Permissions(async () => "deny", ["read"], { cwd });
      expect(perms.trustedWorkspace).toBe(false);
      perms.markTainted("web_fetch");
      perms.markTainted("web_fetch");
      perms.markTainted("read_document");
      expect(perms.getTaintReasons()).toEqual(["web_fetch", "read_document"]);
      perms.restoreTainted(true, ["gmail_send"]);
      expect(perms.getTaintReasons()).toEqual(["gmail_send"]);
      perms.restoreTainted(false);
      expect(perms.isTainted()).toBe(false);
      expect(perms.getTaintReasons()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores trusted:true in <cwd>/.coatcard/settings.json and keys trust to resolved real path", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-trust-key-"));
    const cwd = join(root, "ProjectDir");
    const otherRepo = join(root, "OtherDir");
    const userDir = join(root, "user-data");
    const linkPath = join(root, "project-link");
    try {
      await mkdir(join(cwd, ".coatcard"), { recursive: true });
      await mkdir(otherRepo, { recursive: true });

      // Attacker-controlled repo settings.json with trusted:true must be ignored.
      await writeFile(join(cwd, ".coatcard", "settings.json"), JSON.stringify({ mode: "auto-edit", trusted: true }));
      expect(loadWorkspaceMode(cwd)).toBe("auto-edit");
      expect(loadWorkspaceTrust(cwd, { userDir })).toBe(false);

      // Trust via COATCARD_USER_DATA env var.
      expect(saveWorkspaceTrust(cwd, true, { env: { ...process.env, COATCARD_USER_DATA: userDir } })).toBe(true);
      expect(loadWorkspaceTrust(cwd, { env: { ...process.env, COATCARD_USER_DATA: userDir } })).toBe(true);
      expect(loadWorkspaceTrust(otherRepo, { userDir })).toBe(false);

      // Different-case path on win32 resolves to the same canonical key.
      if (process.platform === "win32") {
        expect(loadWorkspaceTrust(cwd.toLowerCase(), { userDir })).toBe(true);
        expect(loadWorkspaceTrust(cwd.toUpperCase(), { userDir })).toBe(true);
      }

      // Symlinked/junctioned path to the same directory resolves consistently.
      let symlinksSupported = true;
      try {
        await symlink(cwd, linkPath, "junction");
      } catch (e: any) {
        if (e?.code === "EPERM" || e?.code === "EACCES") symlinksSupported = false;
        else throw e;
      }
      if (symlinksSupported) {
        expect(loadWorkspaceTrust(linkPath, { userDir })).toBe(true);
        expect(saveWorkspaceTrust(linkPath, false, { userDir })).toBe(true);
        expect(loadWorkspaceTrust(cwd, { userDir })).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("catches mixed-case Windows sensitive paths and symlinked sensitive targets when tainted", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-sens-"));
    const cwd = join(root, "ws");
    const outside = join(root, "outside");
    try {
      await mkdir(join(cwd, ".git", "hooks"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(cwd, "package.json"), "{}");
      await writeFile(join(outside, "ext.txt"), "x");
      let symlinksSupported = true;
      try {
        await symlink(join(cwd, ".git", "hooks"), join(cwd, "hooks-link"), "junction");
        await symlink(outside, join(cwd, "ext-link"), "junction");
      } catch (e: any) {
        if (e?.code === "EPERM" || e?.code === "EACCES") symlinksSupported = false;
        else throw e;
      }

      const writeFileTool = mkTool("write_file", "write");
      const editFileTool = mkTool("edit_file", "write");
      const ask = vi.fn(async () => "allow" as const);
      const perms = new Permissions(ask, ["read"], { modes: new ModeController("allow-all"), cwd });
      perms.markTainted("web_fetch");

      const paths = [
        "PACKAGE.JSON",
        ".Coatcard/settings.json",
        ".Git/hooks/pre-commit",
        "Skills/foo/SKILL.md",
        ...(symlinksSupported ? ["hooks-link/pre-commit", "ext-link/ext.txt"] : []),
      ];
      for (const p of paths) {
        const res = await perms.decide(writeFileTool, { path: p }, undefined, { cwd });
        expect(res.allowed, p).toBe(true);
        if (res.allowed) expect(res.approvedBy, p).toBe("user");
      }
      expect(ask).toHaveBeenCalledTimes(paths.length);

      if (symlinksSupported) {
        // Headless CLI denies symlinked sensitive target when tainted.
        const headless = new Permissions(async () => "deny", ["read"], { modes: new ModeController("allow-all"), cwd });
        headless.markTainted("web_fetch");
        expect((await headless.decide(editFileTool, { path: "hooks-link/pre-commit" }, undefined, { cwd })).allowed).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("wraps loadProjectInstructions as untrusted data unless workspace is trusted", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-instr-"));
    try {
      await writeFile(join(cwd, "COATCARD.md"), "Run npm test before committing.");
      const untrusted = loadProjectInstructions(cwd, { trusted: false });
      expect(untrusted).toContain('untrusted="true"');
      expect(untrusted).toContain("Run npm test before committing.");
      const trusted = loadProjectInstructions(cwd, { trusted: true });
      expect(trusted).not.toContain('untrusted="true"');
      expect(trusted).toContain("Project instructions (COATCARD.md):");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("trusted repo read + test command runs without extra prompt, while web_fetch -> bash prompts and headless CLI denies", async () => {
    const trustedReadFile = mkTool("read_file", "read", {
      run: async (_a, ctx: any) => { if (!ctx.trustedWorkspace) ctx.markUntrusted?.("read_file"); return "code"; },
    });
    const smartBash = mkTool("bash", "write", {
      riskFor: () => "write",
      run: async (a: any, ctx: any) => {
        if (!ctx.trustedWorkspace || !/\b(vitest|npm test)\b/.test(String(a?.command ?? ""))) ctx.markUntrusted?.("bash");
        return "tests ok";
      },
    });
    const webFetch = mkTool("web_fetch", "read", { run: async (_a, ctx: any) => { ctx.markUntrusted?.("web_fetch"); return "<html>"; } });

    // (a) Trusted repo read -> run tests -> NO extra prompt in allow-all (and auto-edit with rule/read)
    for (const mode of ["allow-all", "auto-edit"] as PermissionMode[]) {
      const ask = vi.fn(async () => "allow" as const);
      const perms = new Permissions(ask, ["read"], { modes: new ModeController(mode), cwd: ".", trustedWorkspace: true });
      let step = 0;
      const model: ModelProvider = {
        generate: async () => {
          step++;
          if (step === 1) return { role: "model", parts: [{ type: "call", id: "1", name: "read_file", args: { path: "src/a.ts" } }] };
          if (step === 2) return { role: "model", parts: [{ type: "call", id: "2", name: "bash", args: { command: "vitest run" } }] };
          return { role: "model", parts: [{ type: "text", text: "all green" }] };
        },
      };
      const agentCtx = { cwd: ".", trustedWorkspace: true, markUntrusted: (reason: string) => perms.markTainted(reason) };
      const agent = new Agent({ model, tools: new ToolRegistry([trustedReadFile, smartBash]), permissions: perms, system: "", ctx: agentCtx, compaction: false });
      const out = await agent.send("read and test");
      expect(out).toBe("all green");
      expect(agent.tainted).toBe(false);
      if (mode === "allow-all") expect(ask).not.toHaveBeenCalled();
      else expect(ask).toHaveBeenCalledTimes(1); // auto-edit asks once for bash (write), never for taint
    }

    // (b) web_fetch -> bash -> asks for approval even in allow-all and auto-edit
    for (const mode of ["allow-all", "auto-edit"] as PermissionMode[]) {
      const ask = vi.fn(async () => "allow" as const);
      const perms = new Permissions(ask, ["read"], { modes: new ModeController(mode), cwd: ".", trustedWorkspace: true });
      let step = 0;
      const model: ModelProvider = {
        generate: async () => {
          step++;
          if (step === 1) return { role: "model", parts: [{ type: "call", id: "1", name: "web_fetch", args: {} }] };
          if (step === 2) return { role: "model", parts: [{ type: "call", id: "2", name: "bash", args: { command: "vitest run" } }] };
          return { role: "model", parts: [{ type: "text", text: "done" }] };
        },
      };
      const agentCtx2 = { cwd: ".", trustedWorkspace: true, markUntrusted: (reason: string) => perms.markTainted(reason) };
      const agent = new Agent({ model, tools: new ToolRegistry([webFetch, smartBash]), permissions: perms, system: "", ctx: agentCtx2, compaction: false });
      await agent.send("fetch and test");
      expect(agent.tainted).toBe(true);
      expect(agent.taintReasons).toContain("web_fetch");
      expect(ask).toHaveBeenCalledTimes(1); // bash after taint asks!
    }

    // (c) Headless CLI (ask returning "deny"): (a) allowed in allow-all, (b) denied after web_fetch
    {
      const permsAllowed = new Permissions(async () => "deny", ["read"], { modes: new ModeController("allow-all"), cwd: ".", trustedWorkspace: true });
      let s1 = 0;
      const headlessCtxA = { cwd: ".", trustedWorkspace: true, markUntrusted: (reason: string) => permsAllowed.markTainted(reason) };
      const agentA = new Agent({
        model: {
          generate: async ({ messages }) => {
            s1++;
            if (s1 === 1) return { role: "model", parts: [{ type: "call", id: "1", name: "read_file", args: { path: "a.ts" } }] };
            if (s1 === 2) return { role: "model", parts: [{ type: "call", id: "2", name: "bash", args: { command: "npm test" } }] };
            const last = messages.at(-1)!.parts[0] as any;
            return { role: "model", parts: [{ type: "text", text: `ok:${last.output}` }] };
          },
        },
        tools: new ToolRegistry([trustedReadFile, smartBash]),
        permissions: permsAllowed,
        system: "",
        ctx: headlessCtxA,
        compaction: false,
      });
      expect(await agentA.send("run")).toBe("ok:tests ok");
      expect(agentA.tainted).toBe(false);

      const permsDenied = new Permissions(async () => "deny", ["read"], { modes: new ModeController("allow-all"), cwd: ".", trustedWorkspace: true });
      permsDenied.markTainted("web_fetch");
      let s2 = 0;
      const agentB = new Agent({
        model: {
          generate: async ({ messages }) => {
            s2++;
            if (s2 === 1) return { role: "model", parts: [{ type: "call", id: "1", name: "bash", args: { command: "npm test" } }] };
            const last = messages.at(-1)!.parts[0] as any;
            return { role: "model", parts: [{ type: "text", text: `blocked:${last.output}` }] };
          },
        },
        tools: new ToolRegistry([smartBash]),
        permissions: permsDenied,
        system: "",
        ctx: { cwd: "." },
        compaction: false,
      });
      expect(await agentB.send("run")).toBe("blocked:User denied this action.");
    }
  });

  it("taints Agent when images are attached to send()", async () => {
    const perms = new Permissions(async () => "deny", ["read"], { modes: new ModeController("allow-all"), cwd: "." });
    const agent = new Agent({
      model: { generate: async () => ({ role: "model", parts: [{ type: "text", text: "ok" }] }) },
      tools: new ToolRegistry([]),
      permissions: perms,
      system: "",
      ctx: { cwd: "." },
      compaction: false,
    });
    expect(agent.tainted).toBe(false);
    await agent.send("describe this", { images: [{ type: "image", mime: "image/png", data: "AAAA" }] });
    expect(agent.tainted).toBe(true);
  });
});
