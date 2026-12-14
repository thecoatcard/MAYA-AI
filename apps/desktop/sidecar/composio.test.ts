import { afterEach, describe, expect, it, vi } from "vitest";
import { composioRequest, composioTools, reviewedComposioActions, setComposioReadTrust } from "./composio.js";
import { ModeController, Permissions } from "@coatcard/core";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Composio sidecar", () => {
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
    vi.stubEnv("AIMAGIC_BASE_URL", "https://aimagicbackend.onrender.com");
    const fetcher = vi.fn(async (url: string, _options: RequestInit) => ({ ok: true, json: async () => url.includes("tool-meta") ? { readOnly: true, version: "v1" } : { resultType: "completed" } }));
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    expect(execute.riskFor?.({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." })).toBe("external");
    const ask = vi.fn(async () => "allow" as const);
    const permissions = new Permissions(ask, ["read"], { modes: new ModeController("allow-all") });
    expect(permissions.needsApproval(execute, { tool: "GMAIL_FETCH_EMAILS", arguments: {} })).toBe(true);
    await execute.run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://aimagicbackend.onrender.com/v1/composio/execute");
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(String(options.body))).toEqual({ tool: "GMAIL_FETCH_EMAILS", arguments: {} });
    expect(reviewedComposioActions()).toContainEqual({ tool: "GMAIL_FETCH_EMAILS", version: "v1", trusted: false });
    setComposioReadTrust("GMAIL_FETCH_EMAILS", true);
    expect(permissions.needsApproval(execute, { tool: "GMAIL_FETCH_EMAILS", arguments: {} })).toBe(false);
    await execute.run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." });
    expect(JSON.parse(String(fetcher.mock.calls[2]![1].body))).toEqual({ tool: "GMAIL_FETCH_EMAILS", arguments: {}, trustedVersion: "v1" });
  });

  it("never trusts an action with write or destructive metadata", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_EMAIL", "unsafe@example.com");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://aimagicbackend.onrender.com");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes("tool-meta")
        ? { readOnly: false, version: "v1" }
        : { resultType: "completed" },
    })));
    const execute = composioTools.find((tool) => tool.name === "composio_execute")!;
    const permissions = new Permissions(vi.fn(async () => "allow" as const), ["read"], { modes: new ModeController("allow-all") });
    for (const tool of ["GMAIL_SEND_EMAIL", "GITHUB_DELETE_REPO"]) {
      const args = { tool, arguments: {} };
      expect(permissions.needsApproval(execute, args)).toBe(true);
      const autoEdit = new Permissions(vi.fn(async () => "allow" as const), ["read"], { modes: new ModeController("auto-edit") });
      expect(autoEdit.needsApproval(execute, args)).toBe(true);
      await execute.run(args, { cwd: "." });
      expect(reviewedComposioActions()).not.toContainEqual(expect.objectContaining({ tool }));
      expect(() => setComposioReadTrust(tool, true)).toThrow(/Review and run this read-only action/);
      expect(permissions.needsApproval(execute, args)).toBe(true);
    }
  });
});

it("does not send a connector bearer to an unapproved base or follow a gateway redirect", async () => {
  vi.stubEnv("AIMAGIC_TOKEN", "test-token");
  vi.stubEnv("AIMAGIC_BASE_URL", "https://example.test");
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 307, headers: { Location: "https://example.test" } }));
  vi.stubGlobal("fetch", fetcher);
  await expect(composioRequest("toolkits")).rejects.toThrow("approved");
  expect(fetcher).not.toHaveBeenCalled();
  vi.stubEnv("AIMAGIC_BASE_URL", "https://aimagicbackend.onrender.com");
  await expect(composioRequest("toolkits")).rejects.toThrow("Could not reach");
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledWith("https://aimagicbackend.onrender.com/v1/composio/toolkits", expect.objectContaining({ redirect: "error" }));
});
