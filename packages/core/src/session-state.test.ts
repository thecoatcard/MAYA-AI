import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { deleteSession, listSessions, loadSession, newSessionId, saveSession } from "./session.js";
import type { Message } from "./types.js";

const fixture = vi.hoisted(() => ({ blocked: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: async (path: Parameters<typeof fs.rm>[0], options?: Parameters<typeof fs.rm>[1]) => {
    if (fixture.blocked && typeof path === "string" && basename(dirname(path)) === "attachments") {
      throw Object.assign(new Error("fixture permission failure"), { code: "EACCES" });
    }
    return fs.rm(path, options);
  } };
});

const h: Message[] = [{ role: "user", parts: [{ type: "text", text: "healthy" }] }];

describe("session metadata and partial cleanup", () => {
  it("does not hide healthy sessions when another record has a malformed timestamp", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-session-meta-"));
    try {
      await saveSession(cwd, "healthy", h);
      const good = await loadSession(cwd, "healthy");
      await writeFile(join(cwd, ".coatcard", "sessions", "broken.json"), JSON.stringify({ ...good, id: "broken", updatedAt: 9 }));
      expect((await listSessions(cwd)).map(s => s.id)).toEqual(["healthy"]);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it.each(["{unfinished", '{"id":"broken","history":[]}'])("preserves a malformed existing baseline byte for byte", async (bad) => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-session-preserve-"));
    try {
      await saveSession(cwd, "healthy", h);
      const file = join(cwd, ".coatcard", "sessions", "broken.json");
      await writeFile(file, bad);
      await expect(saveSession(cwd, "broken", h)).rejects.toThrow("It was not changed");
      expect(await readFile(file, "utf8")).toBe(bad);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it("allocates distinct safe IDs within the same clock tick", () => {
    const d = new Date("2026-01-02T03:04:05.123Z");
    const ids = Array.from({ length: 100 }, () => newSessionId(d));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(id => /^2026-01-02T03-04-05-123Z-[0-9a-f-]+$/.test(id))).toBe(true);
  });

  it("keeps a retryable conversation after attachment cleanup fails and deletes on retry", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-session-cleanup-"));
    try {
      await saveSession(cwd, "fixture", h);
      fixture.blocked = true;
      await expect(deleteSession(cwd, "fixture")).rejects.toThrow("kept so you can retry");
      expect((await loadSession(cwd, "fixture")).history).toEqual(h);
      fixture.blocked = false;
      await expect(deleteSession(cwd, "fixture")).resolves.toBeUndefined();
      await expect(loadSession(cwd, "fixture")).rejects.toThrow("No such session");
    } finally { fixture.blocked = false; await rm(cwd, { recursive: true, force: true }); }
  });
});

it("round-trips the optional CLI checklist without changing legacy session and listing behavior", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cc-cli-todos-"));
  try {
    const todos = [{ content: "First fixture", status: "in_progress" as const }, { content: "Second fixture", status: "completed" as const }];
    await saveSession(cwd, "old", h);
    await saveSession(cwd, "with-todos", h, { todos });
    expect((await loadSession(cwd, "old")).todos).toBeUndefined();
    expect((await loadSession(cwd, "with-todos")).todos).toEqual(todos);
    expect(await listSessions(cwd)).not.toEqual(expect.arrayContaining([expect.objectContaining({ todos })]));
    await saveSession(cwd, "with-todos", h);
    expect((await loadSession(cwd, "with-todos")).todos).toEqual(todos);
    await saveSession(cwd, "with-todos", h, { todos: [] });
    expect((await loadSession(cwd, "with-todos")).todos).toEqual([]);
    const file = join(cwd, ".coatcard", "sessions", "with-todos.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, todos: [{ content: "invalid", status: "wrong" }] }));
    expect((await loadSession(cwd, "with-todos")).todos).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
