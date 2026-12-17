import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ parser: vi.fn(), fetch: vi.fn(), search: vi.fn(), logout: vi.fn(), release: vi.fn() }));
vi.mock("mailparser", () => ({ simpleParser: mock.parser }));
vi.mock("imapflow", () => ({ ImapFlow: class {
  connect = vi.fn(async () => {});
  search = mock.search;
  fetch = mock.fetch;
  logout = mock.logout;
  async getMailboxLock() { return { release: mock.release }; }
} }));
import { gmailTools } from "./index.js";

describe("Gmail results", () => {
  it("CX27: returns metadata and other snippets when one parser fails or the source is unavailable", async () => {
    mock.search.mockResolvedValue([11, 12, 13, 14]);
    mock.fetch.mockImplementation(async function* () {
      yield { uid: 14, source: Buffer.from("good"), envelope: { subject: "Good" } };
      yield { uid: 13, source: Buffer.from("bad"), envelope: { subject: "Parse problem" } };
      yield { uid: 12, envelope: { subject: "Missing source", date: "invalid date" } };
    });
    mock.parser.mockResolvedValueOnce({ text: "good snippet", attachments: [] })
      .mockRejectedValueOnce(new Error("fixture-only parser diagnostic"));
    const t = gmailTools({ user: "fixture@example.test", appPassword: "fake-fixture-token" }).find((tool) => tool.name === "gmail_search")!;
    const out = await t.run({ limit: 3 }, { cwd: "." });
    expect(out).toContain('next offset 3; 2 snippet(s) unavailable');
    expect(out).toContain('"snippet": "good snippet"');
    expect(out).toContain('"subject": "Parse problem"');
    expect(out).toContain('"snippetStatus": "parse_failed"');
    expect(out).toContain('"snippetStatus": "source_unavailable"');
    expect(out).not.toContain("fixture-only parser diagnostic");
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.logout).toHaveBeenCalledOnce();
  });
  it("CX27: keeps completed rows after the fetch stream fails with a visible recheck offset", async () => {
    mock.search.mockResolvedValue([11, 12, 13]);
    mock.fetch.mockImplementation(async function* () {
      yield { uid: 12, envelope: { subject: "Read metadata" } };
      throw new Error("fixture-only stream diagnostic");
    });
    const t = gmailTools({ user: "fixture@example.test", appPassword: "fake-fixture-token" }).find((tool) => tool.name === "gmail_search")!;
    const out = await t.run({ limit: 2, offset: 1 }, { cwd: "." });
    expect(out).toContain("partial page, 1 requested message(s) could not be loaded");
    expect(out).toContain("use offset 1");
    expect(out).toContain("Read metadata");
    expect(out).not.toContain("fixture-only stream diagnostic");
  });
});
