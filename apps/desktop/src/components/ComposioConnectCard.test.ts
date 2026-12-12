import { describe, expect, it } from "vitest";
import { isSecureOAuthUrl } from "./ComposioConnectCard.js";

describe("isSecureOAuthUrl", () => {
  it("accepts https:// URLs and rejects insecure or malformed URLs", () => {
    expect(isSecureOAuthUrl("https://backend.composio.dev/api/v3/oauth?state=123")).toBe(true);
    expect(isSecureOAuthUrl("http://backend.composio.dev/oauth")).toBe(false);
    expect(isSecureOAuthUrl("javascript:alert(1)")).toBe(false);
    expect(isSecureOAuthUrl("file:///etc/passwd")).toBe(false);
    expect(isSecureOAuthUrl("")).toBe(false);
    expect(isSecureOAuthUrl(undefined)).toBe(false);
    expect(isSecureOAuthUrl("not a url")).toBe(false);
  });
});
