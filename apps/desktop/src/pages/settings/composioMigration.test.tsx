import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Transport } from "../../transport.js";
import { ComposioSection } from "./ComposioSection.js";
import { beginComposioAuthorization } from "./composioMigration.js";

const { renderRequest } = vi.hoisted(() => ({ renderRequest: vi.fn() }));
vi.mock("../../hooks/useTransport.js", () => ({ useTransport: () => ({ request: renderRequest }) }));

describe("opt-in Composio marketplace", () => {
  it("renders the search form for browsing composio apps without calling the gateway on first display", () => {
    const output = renderToStaticMarkup(<ComposioSection />);
    expect(output).toContain("Browse apps");
    expect(output).toContain("Search apps");
    expect(output).toContain("Connect an app to use it in chat");
    expect(renderRequest).not.toHaveBeenCalled();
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
