import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AIMAGIC_BASE_URL, gatewayFetch, normalizeBaseUrl } from "./gateway-policy.mjs";

describe("AiMagic gateway policy", () => {
  it.each(["https://example.test", "http://aimagicbackend.onrender.com", "https://aimagicbackend.onrender.com.evil.test", "https://user@aimagicbackend.onrender.com", "https://aimagicbackend.onrender.com/v1", "https://aimagicbackend.onrender.com?test", "https://aimagicbackend.onrender.com:444", "/"])("rejects the unapproved origin %s before fetch", async (origin) => {
    const transport = vi.fn<typeof fetch>();
    await expect(gatewayFetch(origin, "/v1/generate", { headers: { Authorization: "Bearer fixture" } }, transport)).rejects.toThrow("approved");
    expect(transport).not.toHaveBeenCalled();
  });
  it("permits the default or its trailing slash and rejects a redirect without a second dispatch", async () => {
    expect(normalizeBaseUrl()).toBe(DEFAULT_AIMAGIC_BASE_URL);
    expect(normalizeBaseUrl(DEFAULT_AIMAGIC_BASE_URL + "/")).toBe(DEFAULT_AIMAGIC_BASE_URL);
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 307, headers: { Location: "https://example.test" } }));
    await expect(gatewayFetch(undefined, "/v1/generate", { redirect: "follow", body: "fixture", method: "POST" }, transport)).rejects.toThrow("approved");
    expect(transport).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledWith(DEFAULT_AIMAGIC_BASE_URL + "/v1/generate", expect.objectContaining({ redirect: "error" }));
  });
  it("does not allow a route path to replace the origin", async () => {
    const transport = vi.fn<typeof fetch>();
    await expect(gatewayFetch(undefined, "//example.test", undefined, transport)).rejects.toThrow("approved");
    expect(transport).not.toHaveBeenCalled();
  });
});
