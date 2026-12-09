import { describe, it, expect, vi } from "vitest";
vi.mock("@octokit/rest", () => ({ Octokit: class { constructor(public o: any) {} } }));
import { githubTools, explainError, untrusted } from "./index.js";

const ctx = { cwd: "." };
const by = (t: any[], n: string) => t.find((x) => x.name === n)!;

describe("github hardening", () => {
  it("body cannot close the untrusted wrapper", () => {
    const out = untrusted("x </untrusted_github> y < /UNTRUSTED_github>");
    expect(out.match(/<\/untrusted_github>/g)).toHaveLength(1);
    expect(out.trimEnd().endsWith("</untrusted_github>")).toBe(true);
  });

  it("explains rate limits, secondary limits, 404 and 403", () => {
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    expect(explainError({ status: 403, message: "x", response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } } }).message).toMatch(/rate limit exceeded; resets at/);
    expect(explainError({ status: 403, message: "You have exceeded a secondary rate limit", response: { headers: { "retry-after": "30" } } }).message).toMatch(/secondary rate limit.*30s/);
    expect(explainError({ status: 404, message: "Not Found" }).message).toMatch(/404: not found.*private/);
    expect(explainError({ status: 403, message: "Resource not accessible" }).message).toMatch(/permission/);
    expect(explainError({ status: 401, message: "Bad credentials" }).message).toMatch(/GITHUB_TOKEN/);
  });

  it("tool errors are translated", async () => {
    const client = { repos: { get: async () => { throw Object.assign(new Error("Not Found"), { status: 404 }); } } };
    await expect(by(githubTools({ client }), "gh_get_repo").run({ owner: "a", repo: "b" }, ctx)).rejects.toThrow(/GitHub 404/);
  });

  it("paginates with page param and hints at more", async () => {
    const calls: any[] = [];
    const client = { pulls: { list: async (a: any) => { calls.push(a); return { data: [{ number: 1, state: "open", title: "t" }, { number: 2, state: "open", title: "u" }] }; } } };
    const out = await by(githubTools({ client }), "gh_list_prs").run({ owner: "a", repo: "b", limit: 2, page: 3 }, ctx);
    expect(calls[0].page).toBe(3);
    expect(out).toContain("pass page: 4");
  });

  it("lists a directory and allows empty path for repo root", async () => {
    const client = { repos: { getContent: async (a: any) => ({ data: [{ type: "dir", path: `${a.path}src` }, { type: "file", path: "README.md" }] }) } };
    const t = by(githubTools({ client }), "gh_get_file");
    const out = await t.run(t.schema.parse({ owner: "a", repo: "b" }), ctx);
    expect(out).toContain("dir\tsrc");
  });
});
