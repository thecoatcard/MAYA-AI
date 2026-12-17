import { describe, expect, it, vi } from "vitest";
import type { Transport } from "../transport.js";
import type { AgentInfo, SkillInfo } from "./extensions.js";
import { checkTaskHelper, parseHelperName, recheckHelperNote } from "./taskHelperPreview.js";

const agent: AgentInfo = { name: "reviewer", description: "unused", status: "enabled", scope: "project", sha256: "a".repeat(64), ceiling: "plan", tools: ["read_file", "grep"] };
const skill: SkillInfo = { name: "notes", description: "unused", status: "enabled", scope: "user", source: "user", sha256: "b".repeat(64), userInvocable: true };
const fake = ({ agents = [agent], skills = [skill], after = "/fixture/a" }: { agents?: AgentInfo[]; skills?: SkillInfo[]; after?: string } = {}) => {
  let workspaceCalls = 0;
  const request = vi.fn(async (method: string) => {
    if (method === "workspace.get") return { cwd: workspaceCalls++ ? after : "/fixture/a" };
    if (method === "agents.list") return { agents };
    if (method === "skills.list") return { skills };
    throw new Error("unexpected RPC: " + method);
  });
  return { request } as unknown as Pick<Transport, "request">;
};
const current = () => true;

describe("task helper preview (never dispatches)", () => {
  it("accepts exactly one typed helper and no prompt or fuzzy instruction", () => {
    expect(parseHelperName(" AGENT:Reviewer ")).toEqual({ kind: "agent", name: "reviewer" });
    for (const input of ["", "reviewer", "Use agent:reviewer", "agent:reviewer skill:notes", "agent:../reviewer", "skill:" + "x".repeat(65)])
      expect(parseHelperName(input)).toBeUndefined();
  });

  it("checks only the requested fresh catalog without sending any task or raw prompt", async () => {
    const tp = fake();
    expect(await checkTaskHelper(tp, { kind: "agent", name: "reviewer" }, current)).toEqual({ kind: "agent", name: "reviewer", scope: "project", sha256: agent.sha256 });
    expect(tp.request).toHaveBeenNthCalledWith(1, "workspace.get");
    expect(tp.request).toHaveBeenNthCalledWith(2, "agents.list", { refresh: true });
    expect(tp.request).toHaveBeenNthCalledWith(3, "workspace.get");
    expect(tp.request).toHaveBeenCalledTimes(3);
  });

  it("returns only the scoped exact match, never description/body metadata", async () => {
    expect(await checkTaskHelper(fake(), { kind: "skill", name: "notes" }, current)).toEqual({ kind: "skill", name: "notes", scope: "user", sha256: skill.sha256 });
    expect(await checkTaskHelper(fake(), { kind: "skill", name: "note" }, current)).toBeNull();
  });

  it.each([
    { status: "disabled" }, { status: "broken" }, { status: "shadowed" }, { changed: true },
    { tools: undefined }, { tools: [] }, { tools: ["bash"] }, { tools: ["mcp__local__read"] },
    { mcp: ["local"] }, { skills: ["foreign"] }, { ceiling: "manual" }, { sha256: "" }, { warnings: ["unsafe"] },
  ] as Partial<AgentInfo>[])("rejects ineligible agent metadata %o", async (change) => {
    expect(await checkTaskHelper(fake({ agents: [{ ...agent, ...change }] }), { kind: "agent", name: "reviewer" }, current)).toBeNull();
  });

  it.each([
    { flags: ["has-scripts"] }, { flags: ["mentions-network"] }, { unsupported: ["hooks"] }, { userInvocable: false },
    { source: "user-claude" }, { source: "project" }, { changed: true }, { warnings: ["review"] },
  ] as Partial<SkillInfo>[])("rejects ineligible skill metadata %o", async (change) => {
    expect(await checkTaskHelper(fake({ skills: [{ ...skill, ...change }] }), { kind: "skill", name: "notes" }, current)).toBeNull();
  });

  it("does not fall back to other scopes or ambiguous definitions", async () => {
    const target = { kind: "agent", name: "reviewer" } as const;
    expect(await checkTaskHelper(fake({ agents: [{ ...agent, status: "disabled" }, { ...agent, scope: "user", status: "shadowed" }] }), target, current)).toBeNull();
    expect(await checkTaskHelper(fake({ agents: [agent, { ...agent, scope: "user" }] }), target, current)).toBeNull();
  });

  it("withholds results if the workspace changed or the UI invalidated the request", async () => {
    const target = { kind: "agent", name: "reviewer" } as const;
    expect(await checkTaskHelper(fake({ after: "/fixture/b" }), target, current)).toBeUndefined();
    const tp = fake();
    const valid = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    expect(await checkTaskHelper(tp, target, valid)).toBeUndefined();
    expect(tp.request).toHaveBeenCalledTimes(2);
  });
});

describe("explicit prompt-independent draft note", () => {
  const picked = { kind: "agent", name: "reviewer", scope: "project", sha256: agent.sha256 } as const;
  it("keeps only the matching fresh revision", async () => {
    expect(await recheckHelperNote(fake(), picked, current)).toEqual(picked);
  });
  it.each([{ sha256: "c".repeat(64) }, { scope: "user" }, { status: "disabled" }] as Partial<AgentInfo>[])(
    "refuses a changed definition when adding a note: %o",
    async (change) => {
      expect(await recheckHelperNote(fake({ agents: [{ ...agent, ...change }] }), picked, current)).toBeUndefined();
    },
  );
  it("does not keep a note from an invalidated workspace when checked again", async () => {
    expect(await recheckHelperNote(fake({ after: "/fixture/b" }), picked, current)).toBeUndefined();
  });
});
