import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Transport } from "../../transport.js";
import { ComposioSection } from "./ComposioSection.js";
import { beginComposioAuthorization, legacyComposioOptions } from "./composioMigration.js";

const { renderRequest } = vi.hoisted(() => ({ renderRequest: vi.fn() }));
vi.mock("../../hooks/useTransport.js", () => ({ useTransport: () => ({ request: renderRequest }) }));

const status = [
  { id: "gmail", name: "Mail", configured: true, source: "app" as const, user: "person@example.test", masked: "secret-mask" },
  { id: "github", name: "GitHub", configured: true, source: "env" as const },
  { id: "notion", name: "Notion", configured: true },
  { id: "instagram", name: "Instagram", configured: true },
];

describe("opt-in Composio marketplace", () => {
  it("renders the search form for browsing composio apps without calling the gateway on first display", () => {
    const output = renderToStaticMarkup(<ComposioSection />);
    expect(output).toContain("Browse apps");
    expect(output).toContain("Search apps");
    expect(output).toContain("Connect an app to use it in chat");
    expect(renderRequest).not.toHaveBeenCalled();
  });

  it.each(["custom", "outlook", undefined] as const)("does not mislabel %s mail as Gmail", (provider) => {
    expect(legacyComposioOptions(status, provider).map(({ slug }) => slug)).toEqual(["github", "notion"]);
  });

  it("does not prompt for missing native setups", () => {
    expect(legacyComposioOptions([{ id: "github", name: "GitHub", configured: false }], "gmail")).toEqual([]);
  });

  it("explicit reconnect sends only the toolkit ID, without reading or mutating native credentials", async () => {
    const request = vi.fn(async () => ({ redirectUrl: "https://oauth.example.test/start" }));
    const open = vi.fn();
    await beginComposioAuthorization({ request: request as Transport["request"] }, "github", open);
    expect(request.mock.calls).toEqual([["composio.connect", { toolkit: "github" }]]);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://oauth.example.test/start");
  });

  it.each([undefined, "http://oauth.example.test", "file:///secret", "https://name:password@oauth.example.test"])(
    "rejects an invalid authorization offer %s without opening it", async (redirectUrl) => {
      const request = vi.fn(async () => ({ redirectUrl }));
      const open = vi.fn();
      await expect(beginComposioAuthorization({ request: request as Transport["request"] }, "github", open))
        .rejects.toThrow("No secure connection link");
      expect(open).not.toHaveBeenCalled();
    },
  );
});
