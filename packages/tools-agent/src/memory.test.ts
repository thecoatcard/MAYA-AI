import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, type ToolContext } from "@coatcard/core";
import { makeMemoryTools } from "./memory.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const d = mkdtempSync(join(tmpdir(), "cc-memtool-")); dirs.push(d);
  const store = new MemoryStore(d);
  const [remember, forget, list] = makeMemoryTools(store);
  const ctx = { cwd: "." } as ToolContext;
  return { store, remember: (a: any) => remember.run(remember.schema.parse(a), ctx), forget: (a: any) => forget.run(forget.schema.parse(a), ctx), list: () => list.run({}, ctx), tools: [remember, forget, list] };
}

describe("memory tools", () => {
  it("are read-risk with stable names", () => {
    expect(setup().tools.map((t) => [t.name, t.risk])).toEqual([["remember", "read"], ["forget", "read"], ["list_memories", "read"]]);
  });
  it("remember stores as agent, refuses secrets, refreshes duplicates", async () => {
    const s = setup();
    expect(await s.remember({ text: "User's name is Anand" })).toMatch(/^Remembered \(m_/);
    expect(s.store.list()[0].source).toBe("agent");
    expect(await s.remember({ text: "user's name is anand" })).toMatch(/Already remembered/);
    expect(await s.remember({ text: "my api key is sk-abcdefghijklmnopqrstuvwxyz" })).toMatch(/^Error: refused/);
    expect(await s.remember({ text: "password: hunter2" })).toMatch(/^Error/);
    expect(s.store.list().length).toBe(1);
  });
  it("list and forget by id or query", async () => {
    const s = setup();
    expect(await s.list()).toBe("No memories saved.");
    await s.remember({ text: "Likes green tea" });
    await s.remember({ text: "Lives in Pune" });
    expect(await s.list()).toMatch(/Pune/);
    expect(await s.forget({ idOrQuery: "tea" })).toMatch(/Forgot 1/);
    const id = s.store.list()[0].id;
    expect(await s.forget({ idOrQuery: id })).toMatch(/Forgot 1/);
    expect(await s.forget({ idOrQuery: "zzz" })).toBe("No matching memory.");
  });
});
