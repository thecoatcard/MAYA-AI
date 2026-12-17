import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { latestSessionId, listSessions, loadSession, saveSession } from "./session.js";
import type { Message } from "./types.js";

describe("sessions", () => {
  it("saves, lists, loads and drops raw", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "cc-"));
    try {
      const h: Message[] = [
        { role: "user", parts: [{ type: "text", text: "hello   world" }] },
        { role: "model", parts: [{ type: "text", text: "hi" }], raw: { sig: 1 } },
      ];
      expect(await listSessions(cwd)).toEqual([]);
      await saveSession(cwd, "a", h, { todos: [{ content: "Verified Bearer TestFixtureAbc12345", status: "in_progress" }] });
      await new Promise((r) => setTimeout(r, 5));
      await saveSession(cwd, "b", h.slice(0, 1));
      expect((await listSessions(cwd)).map((s) => s.id)).toEqual(["b", "a"]);
      expect(await latestSessionId(cwd)).toBe("b");
      const s = await loadSession(cwd, "a");
      expect(s.title).toBe("hello world");
      expect(s.todos).toEqual([{ content: "Verified Bearer [REDACTED]", status: "in_progress" }]);
      expect((await listSessions(cwd)).find((item) => item.id === "a")).not.toHaveProperty("todos");
      expect((await loadSession(cwd, "b")).todos).toBeUndefined();
      expect(s.history).toHaveLength(2);
      expect(s.history[1].raw).toBeUndefined();
      await expect(loadSession(cwd, "../x")).rejects.toThrow(/Invalid/);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

describe("session rename/delete (additive)", () => {
  it("rename survives later saves; old files still load; delete removes", async () => {
    const { renameSession, deleteSession } = await import("./session.js");
    const cwd = await mkdtemp(join(tmpdir(), "cc-"));
    try {
      const h: Message[] = [{ role: "user", parts: [{ type: "text", text: "first question" }] }];
      await saveSession(cwd, "a", h);
      expect((await loadSession(cwd, "a")).renamed).toBeUndefined();
      await renameSession(cwd, "a", "  My   title ");
      await saveSession(cwd, "a", [...h, { role: "model", parts: [{ type: "text", text: "x" }] }]);
      const s = await loadSession(cwd, "a");
      expect(s.title).toBe("My title");
      expect(s.history).toHaveLength(2);
      await expect(renameSession(cwd, "nope", "t")).rejects.toThrow(/No such session/);
      await expect(renameSession(cwd, "a", "   ")).rejects.toThrow(/empty/);
      await deleteSession(cwd, "a");
      await expect(deleteSession(cwd, "a")).rejects.toThrow(/No such session/);
      await expect(deleteSession(cwd, "../x")).rejects.toThrow(/Invalid/);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});
