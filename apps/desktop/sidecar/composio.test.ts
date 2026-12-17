import { afterEach, describe, expect, it, vi } from "vitest";
import { composioRequest, composioTools, getComposioToolkitStatus, reviewedComposioActions, setComposioReadTrust, stripLegacyDirectConnectorEnv } from "./composio.js";
import { ModeController, Permissions } from "@coatcard/core";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Composio sidecar", () => {
  const legacyRouter = () => Response.json({
    statusCode: 404, error: "Not Found", message: "Route GET:/v1/composio/toolkit-status?toolkit=gmail not found",
  }, { status: 404 });

  it("CA02 prefers exact account-scoped reads and never falls back on unknown or errors", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-account-token");
    vi.stubEnv("AIMAGIC_BASE_URL", "");
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: "connected" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: "disconnected" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: "unknown" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: "pending" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: "no-auth" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "notion", connectionState: "connected" }))
      .mockResolvedValueOnce(Response.json({ toolkit: "gmail", connectionState: true }))
      .mockResolvedValueOnce(Response.json({ error: "Provider not found" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: "Rate limit" }, { status: 429 }))
      .mockResolvedValueOnce(new Response("bad JSON"))
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetcher);
    for (const want of ["connected", "disconnected", ...Array(9).fill("unknown")]) {
      await expect(getComposioToolkitStatus("gmail")).resolves.toBe(want);
    }
    expect(fetcher).toHaveBeenCalledTimes(11);
    expect(fetcher.mock.calls.every(([url, init]) => String(url).endsWith("/v1/composio/toolkit-status?toolkit=gmail") &&
      new Headers(init?.headers).get("Authorization") === "Bearer fixture-account-token" && init?.method === "GET")).toBe(true);
  });

  it("CA02 accepts only a unique exact complete legacy row after the exact old router 404", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-account-token");
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const cases = [
      [{items: [{slug: "gmail_other", connectionState: "connected"}]}, "unknown"],
      [{items: [{slug: "gmail", connected: false, isNoAuth: false}]}, "unknown"],
      [{items: [{slug: "gmail", connected: true, isNoAuth: false}]}, "connected"],
      [{items: [{slug: "gmail", connected: true, isNoAuth: true}]}, "unknown"],
      [{items: [{slug: "gmail", connected: true, isNoAuth: false, connectionState: "pending"}]}, "unknown"],
      [{items: [{slug: "gmail", connectionState: "disconnected"}]}, "disconnected"],
      [{items: [{slug: "gmail", connectionState: "connected"}], cursor: "next"}, "unknown"],
      [{items: [{slug: "gmail", connectionState: "connected"}, {slug: "gmail", connectionState: "connected"}]}, "unknown"],
    ] as const;
    for (const [reply, want] of cases) {
      fetcher.mockResolvedValueOnce(legacyRouter()).mockResolvedValueOnce(Response.json(reply));
      await expect(getComposioToolkitStatus("gmail")).resolves.toBe(want);
    }
    expect(fetcher.mock.calls.map(([url]) => String(url).split("/v1/composio/")[1])).toEqual(
      cases.flatMap(() => ["toolkit-status?toolkit=gmail", "toolkits?search=gmail"]),
    );
  });

  it("CA02 drops old login results and never starts a fallback under a new account", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-account-one");
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    fetcher.mockImplementationOnce(async () => {
      vi.stubEnv("AIMAGIC_TOKEN", "fixture-account-two");
      return legacyRouter();
    }).mockImplementationOnce(async () => {
      vi.stubEnv("AIMAGIC_EMAIL", "other@example.test");
      return Response.json({ toolkit: "gmail", connectionState: "connected" });
    });
    await expect(getComposioToolkitStatus("gmail")).resolves.toBe("unknown");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(getComposioToolkitStatus("gmail")).resolves.toBe("unknown");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });


  it("CA06 uses the read-only exact status for a generic catalogue toolkit", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-account-token");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ toolkit: "slack", connectionState: "connected" }));
    vi.stubGlobal("fetch", fetcher);
    await expect(getComposioToolkitStatus("slack")).resolves.toBe("connected");
    await expect(getComposioToolkitStatus("invalid toolkit")).resolves.toBe("unknown");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toMatch(/toolkit-status\?toolkit=slack$/);
  });

  it("strips legacy direct settings from only the supplied process env", () => {
    const fixture = { GMAIL_APP_PASSWORD: "legacy-one", GITHUB_TOKEN: "legacy-two", GH_TOKEN: "legacy-three", NOTION_TOKEN: "legacy-four",
      COATCARD_MAIL_PROVIDER: "gmail", AIMAGIC_TOKEN: "current-identity", COATCARD_MODELS: "existing-model", KEEP: "unchanged" };
    stripLegacyDirectConnectorEnv(fixture);
    expect(fixture).toEqual({ AIMAGIC_TOKEN: "current-identity", COATCARD_MODELS: "existing-model", KEEP: "unchanged" });
  });
  it.each(["execute", "connect", "disconnect", "toolkits"])(
    "classifies a deadline during the %s response body and never replays it",
    async (path) => {
      vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
      vi.stubEnv("AIMAGIC_BASE_URL", "");
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      let reading!: () => void;
      const bodyStarted = new Promise<void>(resolve => { reading = resolve; });
      const json = vi.fn(() => new Promise((_resolve, reject) => {
        deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason), { once: true });
        reading();
      }));
      const fetcher = vi.fn(async () => ({ status: 200, ok: true, json } as unknown as Response));
      vi.stubGlobal("fetch", fetcher);
      try {
        const sent = composioRequest(path, path === "toolkits" ? undefined : { fixture: true });
        const outcome = expect(sent).rejects.toThrow(path === "toolkits" ? /Could not reach/ : /may have completed/);
        await bodyStarted;
        deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
        await outcome;
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(json).toHaveBeenCalledOnce();
      } finally {
        timeout.mockRestore();
      }
    },
  );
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
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
      resultType: "completed",
      reviewedExecution: { tool:"GMAIL_FETCH_EMAILS", readOnly:true, versionVerified:true, version:"v1" },
    }));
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
    await vi.waitFor(() => expect(reviewedComposioActions()).toContainEqual({ tool: "GMAIL_FETCH_EMAILS", version: "v1", trusted: false }));
    setComposioReadTrust("GMAIL_FETCH_EMAILS", true);
    expect(permissions.needsApproval(execute, { tool: "GMAIL_FETCH_EMAILS", arguments: {} })).toBe(false);
    await execute.run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: "." });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[1]![1].body))).toEqual({ tool: "GMAIL_FETCH_EMAILS", arguments: {}, trustedVersion: "v1" });
  });

  it("CA20 compacts legacy search catalogues and never forwards provider detail", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
    const names = Array.from({ length: 18 }, (_, i) => `NOTION_ACTION_${i}`);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ success: true, results: [{
      primaryToolSlugs: names, relatedToolSlugs: ["COMPOSIO_GET_TOOL_SCHEMAS"], executionGuidance: "Synthetic detailed text",
    }], toolSchemas: { [names[0]!]: { inputSchema: { type: "object" } } } }));
    vi.stubGlobal("fetch", fetcher);
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    const result = await search.run({ query: "Find notes" }, { cwd: "." });
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("&view=compact");
    expect(JSON.parse(result as string)).toMatchObject({ classification: "untrusted_external_data",
      data: { status: "available", resultCount: 12, matchCount: 18, truncated: true } });
    expect(result).not.toContain("Synthetic");
    expect(result).not.toContain("COMPOSIO_GET_TOOL_SCHEMAS");
    expect(result).not.toContain("inputSchema");
    const schema = composioTools.find(tool => tool.name === "composio_tool_schema")!;
    expect(JSON.parse(await schema.run({ tool: names[0] }, { cwd: "." }) as string).data)
      .toEqual({ tool: names[0], schemaStatus: "unsupported" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("CA20 reads one exact input schema without executing and caps the entire result", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "schema-proof-fixture");
    const tool = "NOTION_FETCH_PAGE";
    const until = Date.now() + 100_000;
    const proof = `${until}.${"a".repeat(64)}`;
    const inputSchema = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1, truncated: false }))
      .mockResolvedValueOnce(Response.json({ tool, schemaStatus: "available", inputSchema, extraneous: "Synthetic other data" }))
      .mockResolvedValueOnce(Response.json({ tool, schemaStatus: "available", inputSchema: { type: "object", enum: ["x".repeat(15_000)] } }))
      .mockResolvedValueOnce(Response.json({ tool: "NOTION_LIST_PAGES", schemaStatus: "available", inputSchema }));
    vi.stubGlobal("fetch", fetcher);
    const schema = composioTools.find(tool => tool.name === "composio_tool_schema")!;
    expect(schema.risk).toBe("read");
    expect(schema.untrusted).toBe(true);
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data).toEqual({ tool, schemaStatus: "discovery_required" });
    expect(fetcher).not.toHaveBeenCalled();
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    const found = await search.run({ query: "Find notes" }, { cwd: "." });
    expect(found).not.toContain(proof);
    expect(found).not.toContain("schemaProof");
    const first = JSON.parse(await schema.run({ tool }, { cwd: "." }) as string);
    expect(first.data).toEqual({ tool, schemaStatus: "available", inputSchema });
    expect(fetcher.mock.calls[1]?.[0]).toMatch(/tool-schema\?tool=NOTION_FETCH_PAGE$/);
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe("GET");
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("x-composio-schema-proof")).toBe(proof);
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data).toEqual({ tool, schemaStatus: "too_large" });
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data).toEqual({ tool, schemaStatus: "unsupported" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(until + 1);
    try {
      expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data)
        .toEqual({ tool, schemaStatus: "discovery_required" });
    } finally { clock.mockRestore(); }
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("CA20 keeps exact schema proofs in the login that performed discovery", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "schema-login-one");
    const tool = "NOTION_FETCH_PAGE";
    const proof = `${Date.now() + 100_000}.${"a".repeat(64)}`;
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1 }));
    vi.stubGlobal("fetch", fetcher);
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    const schema = composioTools.find(tool => tool.name === "composio_tool_schema")!;
    await search.run({ query: "Find notes" }, { cwd: "." });
    vi.stubEnv("AIMAGIC_TOKEN", "schema-login-two");
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data)
      .toEqual({ tool, schemaStatus: "discovery_required" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("CA09 marks ordinary connected app data as externally sourced and untrusted", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ resultType:"completed", rows:[{title:"Meeting notes"}] })));
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    expect(execute.untrusted).toBe(true);
    expect(search.untrusted).toBe(true);
    const output = await execute.run({ tool:"NOTION_FETCH_PAGE", arguments:{} }, { cwd:"." });
    expect(JSON.parse(output)).toMatchObject({ source:"composio", action:"NOTION_FETCH_PAGE",
      classification:"untrusted_external_data", handling:"data_only", data:{rows:[{title:"Meeting notes"}]} });
  });

  it("CA10 cancels an owned search without cancelling a second owner's read", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
    const first = new AbortController(), second = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once:true })))
      .mockResolvedValueOnce(Response.json({ results:[] }));
    vi.stubGlobal("fetch", fetcher);
    const search = composioTools.find(tool => tool.name === "composio_search")!;
    const pending = search.run({query:"Find meeting notes"}, { cwd:".", signal:first.signal });
    const rejected = expect(pending).rejects.toThrow("Fixture stopped");
    const unaffected = search.run({query:"Find meeting notes"}, { cwd:".", signal:second.signal });
    first.abort(new Error("Fixture stopped"));
    await rejected;
    expect(JSON.parse(await unaffected).data).toEqual({ status: "available", items: [], resultCount: 0, matchCount: 0, truncated: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("CA10 treats a cancelled dispatched action as uncertain and never repeats it", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>((_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once:true })));
    vi.stubGlobal("fetch", fetcher);
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    const pending = execute.run({tool:"NOTION_FETCH_PAGE", arguments:{}}, { cwd:".", signal:controller.signal });
    const rejected = expect(pending).rejects.toThrow(/may have completed.*Check the connected app/);
    controller.abort();
    await rejected;
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("coalesces identical in-flight searches only for the same login", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "one");
    const fetcher = vi.fn(async () => Response.json({ results: [] }));
    vi.stubGlobal("fetch", fetcher);
    const search = () => composioTools[0].run({ query: "list mail" }, { cwd: "." });
    const first = [search(), search()];
    vi.stubEnv("AIMAGIC_TOKEN", "two");
    const settled = await Promise.allSettled([...first, search()]);
    expect(settled.map(s => s.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await search();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("CA12 never reviews a later metadata version or an unattested execution", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-first");
    vi.stubEnv("AIMAGIC_EMAIL", "unattested@example.test");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ resultType:"completed", reviewedExecution:null }))
      .mockResolvedValueOnce(Response.json({
        resultType:"completed",
        reviewedExecution:{ tool:"GMAIL_LIST_LABELS", readOnly:true, version:"later", versionVerified:false },
      }));
    vi.stubGlobal("fetch", fetcher);
    const tool = composioTools.find(tool=>tool.name==="composio_execute")!;
    const args = { tool:"GMAIL_LIST_LABELS", arguments:{} };
    await expect(tool.run(args,{cwd:"."})).resolves.toContain("completed");
    expect(fetcher).toHaveBeenCalledOnce();
    await expect(tool.run(args,{cwd:"."})).resolves.toContain("completed");
    expect(fetcher.mock.calls.map(([url])=>String(url).split("/").at(-1))).toEqual(["execute","execute"]);
    expect(reviewedComposioActions()).toEqual([]);
    expect(tool.alwaysReview instanceof Function && tool.alwaysReview(args,{cwd:"."})).toBe(true);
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

it("lists, connects and disconnects in-app through only the secure AiMagic session", async () => {
  vi.stubEnv("AIMAGIC_TOKEN", "fixture-vault-session");
  vi.stubEnv("AIMAGIC_BASE_URL", "");
  vi.stubEnv("COMPOSIO_API_KEY", "");
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [{ slug: "github" }] }))
    .mockResolvedValueOnce(Response.json({ redirectUrl: "https://example.test/oauth-fixture" }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetcher);
  expect(await composioRequest("toolkits")).toEqual({ items: [{ slug: "github" }] });
  expect(await composioRequest("connect", { toolkit: "github" })).toEqual({ redirectUrl: "https://example.test/oauth-fixture" });
  expect(await composioRequest("disconnect", { toolkit: "github" })).toEqual({ ok: true });
  expect(fetcher.mock.calls.map(([url, options]) => [url, options?.method, options?.redirect, new Headers(options?.headers).get("authorization")]))
    .toEqual([
      ["https://aimagicbackend.onrender.com/v1/composio/toolkits", "GET", "error", "Bearer fixture-vault-session"],
      ["https://aimagicbackend.onrender.com/v1/composio/connect", "POST", "error", "Bearer fixture-vault-session"],
      ["https://aimagicbackend.onrender.com/v1/composio/disconnect", "POST", "error", "Bearer fixture-vault-session"],
    ]);
  expect(fetcher.mock.calls.slice(1).map(([, options]) => JSON.parse(String(options?.body)))).toEqual([{ toolkit: "github" }, { toolkit: "github" }]);
});
