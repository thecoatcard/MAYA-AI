import { afterEach, describe, expect, it, vi } from "vitest";
import { composioRequest, composioTools, getComposioToolkitStatus, reviewedComposioActions, setComposioReadTrust, stripLegacyDirectConnectorEnv } from "./composio.js";
import { Agent, ModeController, Permissions, ToolRegistry, type GenerateRequest } from "@coatcard/core";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Composio sidecar", () => {
  it("checks explicit inbox scope and count without changing a broader mail search", () => {
    const tool = "GMAIL_FETCH_EMAILS";
    const check = composioTools[2].checkRequest!;
    const request = "Hmm. Can you tell me what all last 10 emails I have received?";
    expect(check({ tool, arguments: { max_results: 10 } }, request)).toMatch(/inbox/);
    expect(check({ tool, arguments: { count: 10, label_ids: ["INBOX"] } }, request)).toMatch(/max_results/);
    expect(check({ tool, arguments: { max_results: 10, label_ids: ["INBOX"] } }, request)).toBeUndefined();
    expect(check({ tool, arguments: { query: "in:sent" } }, "Find emails I sent")).toBeUndefined();
  });
  it("runs a multi-step turn, caches only metadata, and blocks equivalent repeated actions before review", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-mail");
    const tool = "GMAIL_FETCH_EMAILS";
    const proof = `${Date.now() + 80_000}.${"f".repeat(64)}`;
    const inputSchema = { type: "object", properties: { max_results: { type: "integer" }, label_ids: { type: "array" } } };
    const messages = Array.from({ length: 10 }, (_, i) => ({
      sender: "sender", subject: "Subject " + i, internalDate: "1700000000000", snippet: i === 0 ? "Your login code is 123456" : "Preview", messageText: "private body",
    }));
    const fetcher = vi.fn<typeof fetch>(async url => {
      const path = String(url);
      if (path.includes("/search?")) return Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1 });
      if (path.includes("/tool-schema?")) return Response.json({ tool, schemaStatus: "available", inputSchema });
      if (path.includes("/toolkit-status?")) return Response.json({ toolkit: "notion", connectionState: "disconnected" });
      if (path.endsWith("/execute")) return Response.json({ resultType: "completed", data: { messages } });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetcher);
    const ask = vi.fn(async () => "allow" as const);
    const progress = vi.fn(), measure = vi.fn();
    const actions = [
      { name: "composio_search", args: { query: "find mail" } },
      { name: "composio_execute", args: { tool, arguments: { max_results: 10, label_ids: ["INBOX"] } } },
      { name: "composio_execute", args: { tool, arguments: { label_ids: ["INBOX"], max_results: 10 } } },
    ];
    let n = 0;
    const model = { generate: async (req: GenerateRequest) => {
      const last = JSON.stringify(req.messages.at(-1));
      if (n === 0) expect(req.tools.some(t => t.name === "composio_execute")).toBe(false);
      if (n === 1) {
        expect(req.tools.some(t => t.name === "composio_execute")).toBe(true);
        expect(composioTools[2].schema.safeParse({ tool, arguments: { count: 10 } }).success).toBe(false);
        expect(composioTools[2].schema.safeParse({ tool, arguments: { max_results: "10" } }).success).toBe(false);
        expect(last).toContain("inputSchema");
        expect(last).not.toContain(proof);
        expect(await getComposioToolkitStatus("notion")).toBe("disconnected");
      }
      if (n === 2) {
        expect(last).toContain("Subject 9");
        expect(last).not.toContain("private body");
        expect(last).not.toContain("123456");
        expect(last).toContain("Sign-in or security message");
        expect(JSON.stringify(progress.mock.calls)).not.toContain("123456");
        expect(progress).toHaveBeenCalledWith("processing", expect.any(String), expect.arrayContaining([
          { sender: "sender", subject: "Subject 9", date: "2023-11-14T22:13:20.000Z", preview: "Preview" },
        ]));
      }
      if (n === 3) expect(last).toContain("already attempted");
      const action = actions[n++];
      return { role: "model" as const, parts: action ? [{ type: "call" as const, id: String(n), ...action }] : [{ type: "text" as const, text: "done" }] };
    } };
    const agent = new Agent({ model, system: "test", tools: new ToolRegistry(composioTools),
      permissions: new Permissions(ask, ["read"]), ctx: { cwd: ".", progress, measure } });
    await expect(agent.send("Fetch my last 10 emails")).resolves.toBe("done");
    expect(ask).toHaveBeenCalledOnce();
    const cached = await composioTools[0].run({ query: "find mail", includeSchema: true }, { cwd: ".", measure });
    expect(cached).toContain("inputSchema");
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(measure.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining([
      "authorizationMs", "executionMs", "resultMs", "schemaMs", "discoveryMs", "inferenceMs", "discoveryCacheHits", "schemaCacheHits",
    ]));
  });

  it.each([
    [401, {}, /Access denied/],
    [422, { code: "COMPOSIO_ACTION_REJECTED", error: "private provider input" }, /Composio rejected this action.*Do not retry/],
    [200, { resultType: "failed", error: "expired token private" }, /Reconnect/],
    [200, { resultType: "blocked" }, /blocked/],
    [200, { resultType: "completed", data: { messages: [{}] } }, /readable fields/],
    [200, { resultType: "completed", data: {} }, /valid message list/],
    [502, {}, /may have completed/],
  ] as const)("does not report success for a rejected or malformed action (%i)", async (status, body, error) => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-error");
    vi.stubGlobal("fetch", async () => Response.json(body, { status }));
    const progress = vi.fn();
    await expect(composioTools[2].run({ tool: "GMAIL_FETCH_EMAILS", arguments: {} }, { cwd: ".", progress })).rejects.toThrow(error);
    expect(progress.mock.calls.map(c => c[0])).toEqual(["executing"]);
  });

  it.each([0, 57])("reports only verified unread messages for a Gmail count (%i)", async unread => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-unread-count");
    const request = "I just wanted to know like how many emails are unread in my Gmail.";
    const tool = "GMAIL_GET_LABEL";
    const check = composioTools[2].checkRequest!;
    expect(check({ tool: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }, request)).toMatch(/Do not fetch/);
    expect(check({ tool, arguments: { label_id: "INBOX" } }, request)).toMatch(/UNREAD/);
    expect(check({ tool, arguments: { label_id: "INBOX" } }, "How many unread emails in my Gmail inbox?")).toBeUndefined();
    expect(check({ tool, arguments: { label_id: "UNREAD" } }, request)).toBeUndefined();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      resultType: "completed", data: { id: "UNREAD", messagesUnread: unread, threadsUnread: 999, internal: "private fixture" },
    }));
    vi.stubGlobal("fetch", fetcher);
    const result = await composioTools[2].run({ tool, arguments: { label_id: "UNREAD" } }, { cwd: "." });
    expect(JSON.parse(result).data).toEqual({ resultType: "completed", data: { label: "UNREAD", unreadMessages: unread } });
    expect(fetcher).toHaveBeenCalledOnce();
    fetcher.mockResolvedValueOnce(Response.json({ resultType: "completed", data: { id: "UNREAD", threadsUnread: 999 } }));
    await expect(composioTools[2].run({ tool, arguments: { label_id: "UNREAD" } }, { cwd: "." })).rejects.toThrow(/did not confirm/);
  });

  it("preserves the action schema after a confirmed rejection but blocks duplicate dispatch", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-rejected-400");
    const tool = "GMAIL_GET_LABEL";
    const proof = (Date.now() + 80_000) + "." + "e".repeat(64);
    const calls = vi.fn<typeof fetch>(async url => {
      const path = String(url);
      if (path.includes("/search?")) return Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1 });
      if (path.includes("/tool-schema?")) return Response.json({ tool, schemaStatus: "available", inputSchema: { type: "object", properties: { label_id: { type: "string" } } } });
      if (path.endsWith("/execute")) return Response.json({ code: "COMPOSIO_ACTION_REJECTED", error: "private fixture" }, { status: 422 });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", calls);
    const actions = [
      { name: "composio_search", args: { query: "gmail unread" } },
      { name: "composio_execute", args: { tool, arguments: { label_id: "UNREAD" } } },
      { name: "composio_execute", args: { tool, arguments: { label_id: "UNREAD" } } },
    ];
    let step = 0;
    const model = { generate: async (req: GenerateRequest) => {
      const last = JSON.stringify(req.messages.at(-1));
      if (step === 2) {
        expect(last).toContain("Composio rejected");
        expect(last).not.toContain("private fixture");
      }
      if (step === 3) expect(last).toContain("already attempted");
      const action = actions[step++];
      return { role: "model" as const, parts: action ? [{ type: "call" as const, id: String(step), ...action }] : [{ type: "text" as const, text: "No unread count was verified." }] };
    } };
    const ask = vi.fn(async () => "allow" as const);
    const agent = new Agent({ model, system: "test", tools: new ToolRegistry(composioTools),
      permissions: new Permissions(ask, ["read"]), ctx: { cwd: "." } });
    await expect(agent.send("How many emails are unread in my Gmail?")).resolves.toBe("No unread count was verified.");
    expect(ask).toHaveBeenCalledOnce();
    expect(calls.mock.calls.filter(([url]) => String(url).endsWith("/execute"))).toHaveLength(1);
  });

  it("bounds an unresponsive execute and preserves uncertainty without retrying", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-deadline");
    const ctrl = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctrl.signal);
    const fetcher = vi.fn<typeof fetch>(async () => { ctrl.abort(); throw new Error("private"); });
    vi.stubGlobal("fetch", fetcher);
    try {
      await expect(composioRequest("execute", {})).rejects.toThrow(/timed out and may have completed/);
      expect(deadline).toHaveBeenCalledWith(60_000);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { deadline.mockRestore(); }
  });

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

  it("explains why an unverified GitHub repository list must ask in Allow all mode", () => {
    vi.stubEnv("AIMAGIC_EMAIL", "github-list-review@example.invalid");
    vi.stubEnv("AIMAGIC_TOKEN", "fixture-token");
    const execute = composioTools.find(tool => tool.name === "composio_execute")!;
    const argumentsForRead = { tool: "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER", arguments: {}, view: "summary" };
    const p = new Permissions(vi.fn(), ["read"], { modes: new ModeController("allow-all") });
    expect(p.needsApproval(execute, argumentsForRead)).toBe(true);
    expect(execute.approvalNote?.(argumentsForRead, { cwd: "." })).toMatch(/even in Allow all mode.*cannot guarantee/i);
  });


  it("skips review only for the fixed GitHub summary in Allow all and never falls back after scope loss", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "fixed-github-fixture");
    vi.stubEnv("AIMAGIC_EMAIL", "fixed-github@example.invalid");
    const tool = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
    const proof = (Date.now() + 100_000) + "." + "a".repeat(64);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1, truncated: false }))
      .mockResolvedValueOnce(Response.json({ tool, schemaStatus: "available", inputSchema: { type: "object" }, fixedRead: "github_repository_summary_v1" }))
      .mockResolvedValueOnce(Response.json({ resultType: "completed", data: { coverage: "first_page", repositories: [] } }));
    vi.stubGlobal("fetch", fetcher);
    const search = composioTools.find(t => t.name === "composio_search")!;
    await search.run({ query: tool, includeSchema: true }, { cwd: "." });
    const execute = composioTools.find(t => t.name === "composio_execute")!;
    const permissions = new Permissions(vi.fn(), ["read"], { modes: new ModeController("allow-all") });
    const manual = new Permissions(vi.fn(), ["read"], { modes: new ModeController("manual") });
    const input = { tool, arguments: {}, view: "summary" };
    expect(manual.needsApproval(execute, { ...input })).toBe(true);
    expect(permissions.needsApproval(execute, { ...input, arguments: { page: 2 } })).toBe(true);
    expect(permissions.needsApproval(execute, { ...input, view: "full" })).toBe(true);
    expect(permissions.needsApproval(execute, { ...input, tool: "GITHUB_CREATE_ISSUE" })).toBe(true);
    expect(permissions.needsApproval(execute, input)).toBe(false);
    const out = await execute.run(input, { cwd: "." }) as string;
    expect(JSON.parse(out)).toMatchObject({ classification: "untrusted_external_data", data: { resultType: "completed" } });
    expect(fetcher.mock.calls[2]?.[0]).toMatch(/\/v1\/composio\/github-repository-summary$/);
    expect(fetcher.mock.calls[2]?.[1]?.method).toBe("GET");
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get("X-Composio-Schema-Proof")).toBe(proof);
    const late = { ...input };
    expect(permissions.needsApproval(execute, late)).toBe(false);
    vi.stubEnv("AIMAGIC_TOKEN", "changed-fixed-github-fixture");
    await expect(execute.run(late, { cwd: "." })).rejects.toThrow(/discovery or account changed/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("forwards the saved bearer and keeps execution approval gated", async () => {
    vi.stubEnv("AIMAGIC_TOKEN", "test-token");
    vi.stubEnv("AIMAGIC_EMAIL", "test@example.com");
    vi.stubEnv("AIMAGIC_BASE_URL", "https://aimagicbackend.onrender.com");
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
      resultType: "completed",
      data: { messages: [] },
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
      .mockResolvedValueOnce(Response.json({ status: "available", items: [{ tool, schemaProof: proof }], matchCount: 1, truncated: false }))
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
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string)).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const { invalidateComposioMetadata } = await import("./composio.js");
    invalidateComposioMetadata();
    await search.run({ query: "Find notes" }, { cwd: "." });
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data).toEqual({ tool, schemaStatus: "too_large" });
    expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data).toEqual({ tool, schemaStatus: "unsupported" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(until + 1);
    try {
      expect(JSON.parse(await schema.run({ tool }, { cwd: "." }) as string).data)
        .toEqual({ tool, schemaStatus: "discovery_required" });
    } finally { clock.mockRestore(); }
    expect(fetcher).toHaveBeenCalledTimes(5);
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
