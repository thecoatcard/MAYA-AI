import { describe, expect, it } from "vitest";
import { isBlockedIp, validateUrl, WebError } from "./ssrf.js";
import { safeGet } from "./fetch.js";
import type { HopFn } from "./ssrf.js";

const pub = async () => [{ address: "93.184.216.34", family: 4 }];

describe("isBlockedIp", () => {
  it.each([
    "127.0.0.1", "127.1.2.3", "10.0.0.1", "10.255.255.255", "192.168.1.1", "172.16.0.1", "172.31.255.255", "169.254.169.254", "100.64.0.1", "100.127.1.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe",
    "64:ff9b::7f00:1", "2002:7f00:1::1", "ff02::1", "not-an-ip",
  ])("blocks %s", (ip) => expect(isBlockedIp(ip)).toBe(true));
  it.each(["8.8.8.8", "93.184.216.34", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (ip) => expect(isBlockedIp(ip)).toBe(false));
});

describe("validateUrl", () => {
  const bad: Array<[string, RegExp]> = [
    ["http://localhost/", /private/], ["http://foo.localhost/", /private/], ["http://127.0.0.1/", /private/], ["http://127.9.9.9:8080/", /private/],
    ["http://10.1.2.3/", /private/], ["http://192.168.0.10/", /private/], ["http://172.16.5.5/", /private/], ["http://172.31.5.5/", /private/],
    ["http://169.254.169.254/latest/meta-data/", /private/], ["http://metadata.google.internal/", /private/], ["http://[::1]/", /private/],
    ["http://[::ffff:127.0.0.1]/", /private/], ["http://[::ffff:7f00:1]/", /private/], ["http://[fd00::1]/", /private/], ["http://[fe80::1]/", /private/],
    ["http://2130706433/", /private/], ["http://0x7f000001/", /private/], ["http://0x7f.0.0.1/", /private/], ["http://017700000001/", /private/], ["http://0177.0.0.1/", /private/],
    ["http://127.1/", /private/], ["http://100.64.0.1/", /private/], ["http://0.0.0.0/", /private/],
    ["http://user:pass@example.com/", /credentials/], ["http://user@example.com/", /credentials/],
    ["ftp://example.com/", /http/], ["file:///etc/passwd", /http/], ["javascript:alert(1)", /http/], ["data:text/html,hi", /http/],
    ["http://example.com:22/", /port/], ["https://example.com:3000/", /port/], ["http://example.com:6379/", /port/],
    ["not a url", /valid/], ["", /valid/],
  ];
  it.each(bad)("refuses %s", async (u, re) => {
    await expect(validateUrl(u, pub)).rejects.toThrow(re);
    await expect(validateUrl(u, pub)).rejects.toBeInstanceOf(WebError);
  });
  it("accepts public URLs and standard ports", async () => {
    for (const u of ["https://example.com/a?b=1", "http://example.com:8080/", "https://example.com:8443/", "https://example.com:443/", "https://[2606:4700:4700::1111]/"])
      await expect(validateUrl(u, pub)).resolves.toBeTruthy();
  });
  it("refuses a host whose DNS answer is private, or mixed (rebinding)", async () => {
    await expect(validateUrl("https://evil.example/", async () => [{ address: "10.0.0.5", family: 4 }])).rejects.toThrow(/resolves to a private/);
    await expect(validateUrl("https://evil.example/", async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }])).rejects.toThrow(/private/);
    await expect(validateUrl("https://evil.example/", async () => [{ address: "::ffff:169.254.169.254", family: 6 }])).rejects.toThrow(/private/);
  });
  it("returns the validated IP to connect to", async () => {
    const t = await validateUrl("https://example.com/", pub);
    expect(t.address).toBe("93.184.216.34");
  });
  it("DNS failure is a retryable friendly error", async () => {
    await expect(validateUrl("https://nx.example/", async () => { throw new Error("ENOTFOUND secret-detail"); })).rejects.toMatchObject({ message: "Could not resolve that host.", retryable: true });
  });
});

describe("safeGet redirects", () => {
  const ok = (body = "hi") => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(body), truncated: false });
  it("re-validates every hop: redirect to a private address is refused", async () => {
    const hop: HopFn = async (t) => (t.url.hostname === "example.com" ? { status: 302, headers: { location: "http://169.254.169.254/latest" }, body: Buffer.alloc(0), truncated: false } : ok());
    await expect(safeGet("https://example.com/", { resolve: pub, hop })).rejects.toThrow(/private/);
  });
  it("redirect to a host that resolves privately is refused", async () => {
    const resolve = async (h: string) => (h === "internal.example" ? [{ address: "192.168.1.9", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);
    const hop: HopFn = async (t) => (t.url.hostname === "example.com" ? { status: 301, headers: { location: "https://internal.example/x" }, body: Buffer.alloc(0), truncated: false } : ok());
    await expect(safeGet("https://example.com/", { resolve, hop })).rejects.toThrow(/private/);
  });
  it("follows relative redirects, pins the validated IP, and caps at 5", async () => {
    const seen: string[] = [];
    const hop: HopFn = async (t) => { seen.push(`${t.url.pathname}@${t.address}`); return t.url.pathname === "/b" ? ok("done") : { status: 302, headers: { location: "/b" }, body: Buffer.alloc(0), truncated: false }; };
    const r = await safeGet("https://example.com/a", { resolve: pub, hop });
    expect(r.res.body.toString()).toBe("done");
    expect(seen).toEqual(["/a@93.184.216.34", "/b@93.184.216.34"]);
    const loop: HopFn = async () => ({ status: 302, headers: { location: "/again" }, body: Buffer.alloc(0), truncated: false });
    await expect(safeGet("https://example.com/", { resolve: pub, hop: loop })).rejects.toThrow(/Too many redirects/);
  });
  it("redirect with credentials or bad scheme is refused", async () => {
    const hop = (loc: string): HopFn => async () => ({ status: 302, headers: { location: loc }, body: Buffer.alloc(0), truncated: false });
    await expect(safeGet("https://example.com/", { resolve: pub, hop: hop("http://u:p@example.org/") })).rejects.toThrow(/credentials/);
    await expect(safeGet("https://example.com/", { resolve: pub, hop: hop("file:///etc/passwd") })).rejects.toThrow(/http/);
  });
});
