import { afterEach, describe, expect, it, vi } from "vitest";
import { composioRequest, composioTools, reviewedComposioActions, setComposioReadTrust } from "./composio.js";
import { ModeController, Permissions } from "@coatcard/core";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Composio sidecar", () => {
  it("propagates cancellation to searches and never executes after cancellation", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "cancel-token");
    const controller = new AbortController();
    const reason = new Error("Cancelled by caller");
    const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
      controller.abort(reason);
      options.signal?.throwIfAborted();
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetcher);
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    const ctx = { cwd: ".", signal: controller.signal };
    await expect(search.run({ query: "query" }, ctx)).rejects.toBe(reason);
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
    await expect(composioRequest("execute", {}, controller.signal)).rejects.toBe(reason);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("invalidates the review on a stale version, and never fetches metadata again to upgrade existing trust", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "version-token");
    vi.stubEnv("AIMAGIC_EMAIL", "version@example.test");
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ resultType: "completed" }))
      .mockResolvedValueOnce(Response.json({ readOnly: true, version: "v1" }))
      .mockResolvedValueOnce(Response.json({ resultType: "completed" }))
      .mockResolvedValueOnce(Response.json({ code: "COMPOSIO_REVIEW_REQUIRED" }, { status: 409 }));
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    const args = { tool: "TEST_LIST", arguments: {} };
    const ctx = { cwd: "." };
    await execute.run(args, ctx);
    setComposioReadTrust(args.tool, true);
    await execute.run(args, ctx);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await expect(execute.run(args, ctx)).rejects.toThrow(/Review/);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(execute.riskFor?.(args, ctx)).toBe("external");
    expect(() => setComposioReadTrust(args.tool, true)).toThrow(/Review/);
  });

  it("binds a trusted action to the signed-in session even for a new token with the same email", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "before-token");
    vi.stubEnv("AIMAGIC_EMAIL", "same@example.test");
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ resultType: "completed" }))
      .mockResolvedValueOnce(Response.json({ readOnly: true, version: "v1" }));
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    const args = { tool: "TEST_LIST", arguments: {} };
    const ctx = { cwd: "." };
    await execute.run(args, ctx);
    setComposioReadTrust(args.tool, true);
    expect(execute.riskFor?.(args, ctx)).toBe("read");
    vi.stubEnv("AIMAGIC_TOKEN", "after-token");
    await expect(execute.run(args, ctx)).rejects.toThrow(/Review/);
    expect(reviewedComposioActions()).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("discards results and review metadata that arrive after a session change", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "before-token");
    vi.stubEnv("AIMAGIC_EMAIL", "race@example.test");
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ resultType: "completed" }))
      .mockImplementationOnce(async () => {
        vi.stubEnv("AIMAGIC_TOKEN", "changed-token");
        return Response.json({ readOnly: true, version: "v2" });
      });
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    await expect(execute.run({ tool: "TEST_LIST", arguments: {} }, { cwd: "." })).rejects.toThrow(/may have completed/);
    expect(reviewedComposioActions()).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("treats 502 and ambiguous success bodies as uncertain and never echoes upstream diagnostics", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "private-token");
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ error: "private-token" }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ error: "private-token" }, { status: 400 }));
    vi.stubGlobal("fetch", fetcher);
    for (let i = 0; i < 2; i++) await expect(composioRequest("execute", {})).rejects.toThrow(/may have completed/);
    await expect(composioRequest("search?q=test")).rejects.toThrow(/^Connected app request failed \(400\)$/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("checks current connection status without exposing account identifiers", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    const fetcher = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ items: [{ slug: "github", name: "GitHub", connected: true, accountId: "private" }], cursor: null }) }));
    vi.stubGlobal("fetch", fetcher);
    const tool = composioTools.find((entry) => entry.name === "composio_connections")!;
    const result = JSON.parse(await tool.run({ search: "GitHub" }, { cwd: "." }) as string);
    expect(result.items).toEqual([{ slug: "github", name: "GitHub", connected: true }]);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://example.test/v1/composio/toolkits?search=GitHub");
  });
  it("requires AiMagic sign-in before contacting the backend", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(composioRequest("toolkits")).rejects.toThrow(/Sign in/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not retry an action when its network outcome is unknown", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    const fetcher = vi.fn().mockRejectedValue(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetcher);
    await expect(composioRequest("execute", { tool: "GITHUB_CREATE_ISSUE", arguments: {} }))
      .rejects.toThrow(/may have completed.*Check the connected app/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("forwards the saved bearer and keeps execution approval gated", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_EMAIL", "test@example.com");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    const fetcher = vi.fn(async (url: string, _options: RequestInit) => ({ ok: true, json: async () => url.includes("tool-meta") ? { readOnly: true, version: "v1" } : { resultType: "completed" } }));
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    expect(execute.riskFor?.({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." })).toBe("external");
    const ask = vi.fn(async () => "allow" as const);
    const permissions = new Permissions(ask, ["read"], { modes: new ModeController("manual") });
    expect(permissions.needsApproval(execute, { tool: "GMAIL_FETCH_EMAILS", arguments: {} })).toBe(true);
    await execute.run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://example.test/v1/composio/execute");
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(String(options.body))).toEqual({ tool: "GMAIL_FETCH_EMAILS", arguments: {} });
    expect(reviewedComposioActions()).toContainEqual({ tool: "GMAIL_FETCH_EMAILS", version: "v1", trusted: false });
    setComposioReadTrust("GMAIL_FETCH_EMAILS", true);
    expect(permissions.needsApproval(execute, { tool: "GMAIL_FETCH_EMAILS", arguments: {} })).toBe(false);
    await execute.run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." });
    expect(JSON.parse(String(fetcher.mock.calls[2]![1].body))).toEqual({ tool: "GMAIL_FETCH_EMAILS", arguments: {}, trustedVersion: "v1" });
  });

  it.each(["auto-edit", "allow-all"] as const)("runs Composio actions without prompting in %s", (mode) => {
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    const permissions = new Permissions(vi.fn(async () => "allow" as const), ["read"], { modes: new ModeController(mode) });
    for (const tool of ["GITHUB_GET_USER", "GITHUB_CREATE_ISSUE", "GITHUB_UPDATE_ISSUE"]) {
      expect(permissions.needsApproval(execute, { tool, arguments: {} })).toBe(false);
    }
  });

  it("never trusts an action with write or destructive metadata", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_EMAIL", "unsafe@example.com");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes("tool-meta")
        ? { readOnly: false, version: "v1" }
        : { resultType: "completed" },
    })));
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    const permissions = new Permissions(vi.fn(async () => "allow" as const), ["read"], { modes: new ModeController("manual") });
    for (const tool of ["GMAIL_SEND_EMAIL", "GITHUB_DELETE_REPO"]) {
      const args = { tool, arguments: {} };
      expect(permissions.needsApproval(execute, args)).toBe(true);
      await execute.run(args, { cwd: "." });
      expect(reviewedComposioActions()).not.toContainEqual(expect.objectContaining({ tool }));
      expect(() => setComposioReadTrust(tool, true)).toThrow(/Review and run this read-only action/);
      expect(permissions.needsApproval(execute, args)).toBe(true);
    }
  });

  it("composio_connect returns immediately when already connected and prompts in-chat when disconnected", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    const connectTool = composioTools.find((entry) => entry.name === "composio_connect")!;

    // Already connected
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ items: [{ slug: "github", name: "GitHub", connected: true, isNoAuth: false }] }) })));
    const connectApp = vi.fn(async () => ({ connected: true }));
    const res1 = JSON.parse(await connectTool.run({ toolkit: "github", appName: "GitHub" }, { cwd: ".", connectApp }));
    expect(res1).toEqual({ connected: true, toolkit: "github", name: "GitHub" });
    expect(connectApp).not.toHaveBeenCalled();

    // Disconnected -> prompts in-chat and continues when connected
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ items: [{ slug: "slack", name: "Slack", connected: false, isNoAuth: false }] }) })));
    const res2 = JSON.parse(await connectTool.run({ toolkit: "slack", appName: "Slack" }, { cwd: ".", connectApp }));
    expect(connectApp).toHaveBeenCalledWith({ toolkit: "slack", appName: "Slack" });
    expect(res2).toEqual({ connected: true, toolkit: "slack", name: "Slack" });
  });

  it("composio_connect uses exact slug matching, respects isNoAuth, and handles missing connectApp", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    const connectTool = composioTools.find((entry) => entry.name === "composio_connect")!;

    // Prefix match ("slackbot") must not satisfy "slack"
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [
          { slug: "slackbot", name: "Slackbot", connected: true, isNoAuth: false },
          { slug: "slack", name: "Slack", connected: false, isNoAuth: false },
        ],
      }),
    })));
    const connectApp = vi.fn(async () => ({ connected: false, cancelled: true }));
    const res = JSON.parse(await connectTool.run({ toolkit: "slack", appName: "Slack" }, { cwd: ".", connectApp }));
    expect(connectApp).toHaveBeenCalledWith({ toolkit: "slack", appName: "Slack" });
    expect(res).toEqual({ connected: false, cancelled: true, toolkit: "slack", name: "Slack" });

    // isNoAuth returns connected: true without prompting
    connectApp.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ slug: "hackernews", name: "Hacker News", connected: false, isNoAuth: true }] }),
    })));
    const noAuthRes = JSON.parse(await connectTool.run({ toolkit: "hackernews", appName: "Hacker News" }, { cwd: ".", connectApp }));
    expect(connectApp).not.toHaveBeenCalled();
    expect(noAuthRes).toEqual({ connected: true, toolkit: "hackernews", name: "Hacker News" });

    // Missing connectApp throws a clear error
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ slug: "notion", name: "Notion", connected: false, isNoAuth: false }] }),
    })));
    await expect(connectTool.run({ toolkit: "notion", appName: "Notion" }, { cwd: "." }))
      .rejects.toThrow(/Settings -> Connections/);
  });

  it("keeps composio_execute external when args are missing and returns no reviewed actions when signed out", () => {
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    expect(execute.riskFor?.(undefined as any, { cwd: "." })).toBe("external");
    const permissions = new Permissions(vi.fn(async () => "allow" as const), ["read"], { modes: new ModeController("manual") });
    expect(permissions.needsApproval(execute)).toBe(true);
    vi.stubEnv("AIMAGIC_EMAIL", "");
    expect(reviewedComposioActions()).toEqual([]);
  });

  it("composio_execute hints to use composio_connect when account is not connected", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "No connected account for toolkit" }) })));
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    await expect(execute.run({ tool: "GITHUB_GET_USER", arguments: {} }, { cwd: "." }))
      .rejects.toThrow(/composio_connect/);
  });
});
