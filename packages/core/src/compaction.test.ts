import { describe, expect, it } from "vitest";
import { compactHistory, continuationRecord } from "./compaction.js";
import { SKILL_NOTICE } from "./skills.js";
import type { Message, ModelProvider } from "./types.js";

const userText = (text: string): Message => ({ role: "user", parts: [{ type: "text", text }] });
const modelText = (text: string): Message => ({ role: "model", parts: [{ type: "text", text }] });
const offline: ModelProvider = { generate: async () => { throw Error("offline"); } };

const old: Message[] = [
  { role: "user", parts: [{ type: "text", text: "Please finish the migration" }] },
  { role: "model", parts: [{ type: "call", id: "1", name: "read_file", args: { path: "src/a.ts" } }, { type: "call", id: "2", name: "todo_write", args: { todos: [{ content: "finish migration", status: "in_progress" }] } }, { type: "call", id: "3", name: "ask_user", args: { question: "Which API version?" } }] },
  { role: "user", parts: [{ type: "result", id: "1", name: "read_file", output: "failed safely", isError: true }, { type: "result", id: "2", name: "todo_write", output: "Updated task list." }] },
];
const compact = async (summary?: string): Promise<string> => {
  const history = [...old, { role: "user", parts: [{ type: "text", text: "recent 1" }] }, { role: "user", parts: [{ type: "text", text: "recent 2" }] } ] as Message[];
  const model: ModelProvider = { generate: async () => { if (summary === undefined) throw Error("offline"); return { role: "model", parts: [{ type: "text", text: summary }] }; } };
  await compactHistory(history, model, { thresholdTokens: 1, keepTurns: 2 });
  return history[0].parts[0].type === "text" ? history[0].parts[0].text : "";
};

describe("compaction continuation record", () => {
  it("preserves goals, files, failures, todos, and open questions on summary failure and success", async () => {
    const record = continuationRecord(old);
    for (const text of ["finish the migration", "src/a.ts", "read_file", "finish migration", "Which API version?"]) expect(record).toContain(text);
    for (const text of [await compact(), await compact("brief summary")]) for (const key of ["finish the migration", "src/a.ts", "Tool failures", "failed safely", "finish migration", "Which API version?"]) expect(text).toContain(key);
  });
  it("keeps last confirmed mutation through failures, nonmatching results and declined plans", () => {
    const proposal = (id: string, name: string, args: Record<string, unknown>): Message => ({ role: "model", parts: [{ type: "call", id, name, args }] });
    const result = (id: string, name: string, output: string, isError = false): Message => ({ role: "user", parts: [{ type: "result", id, name, output, isError }] });
    const todos = [{ content: "not accepted", status: "pending" }];
    const history = [...old,
      proposal("rejected", "todo_write", { todos }), result("rejected", "todo_write", "denied", true),
      proposal("pending", "todo_write", { todos }), result("pending", "other_tool", "yes"),
      proposal("declined", "exit_plan_mode", { plan: "declined fixture plan" }), result("declined", "exit_plan_mode", "The user rejected the plan."),
    ];
    const field = (h: Message[]) => continuationRecord(h).split("\n").find(x => x.startsWith("Latest todo/plan state: "))!;
    expect(field(history)).toBe('Latest todo/plan state: [{"content":"finish migration","status":"in_progress"}]');
    history.push(proposal("approved", "exit_plan_mode", { plan: "confirmed fixture plan" }), result("approved", "exit_plan_mode", "The user approved the plan. Plan mode is over: execute the plan."));
    expect(field(history)).toBe('Latest todo/plan state: "Plan: confirmed fixture plan"');
  });

  it("retains whole typed todos when the continuation budget is exceeded", () => {
    const todos = Array.from({ length: 200 }, (_, i) => ({ content: `Task ${i} ` + '"'.repeat(290), status: "pending", unused: "ignored" }));
    const h: Message[] = [
      { role: "model", parts: [{ type: "call", id: "lots", name: "todo_write", args: { todos } }] },
      { role: "user", parts: [{ type: "result", id: "lots", name: "todo_write", output: "Updated task list." }] },
    ];
    const encoded = continuationRecord(h).split("\n").find(line => line.startsWith("Latest todo/plan state: "))!.slice("Latest todo/plan state: ".length);
    expect(encoded.length).toBeLessThanOrEqual(1500);
    const decoded = JSON.parse(encoded);
    expect(decoded.length).toBeGreaterThan(1);
    expect(decoded.length).toBeLessThan(todos.length);
    expect(decoded[0]).toEqual({ content: expect.stringContaining("Task 0 "), status: "pending" });
  });

  it("caps the structured record and redacts known secret shapes", () => {
    const record = continuationRecord([{ role: "user", parts: [{ type: "text", text: "AIza012345678901234567890123456789".repeat(1000) }] }]);
    expect(record.length).toBeLessThanOrEqual(8000);
    expect(record).not.toContain("AIza012345678901234567890123456789");
  });

  it("keeps previous task state, summary and loaded skill through a later summary failure", async () => {
    const opts = { thresholdTokens: 1, keepTurns: 1 };
    const history: Message[] = [...old,
      { role: "model", parts: [{ type: "call", id: "skill", name: "use_skill", args: { name: "migration" } }] },
      { role: "user", parts: [{ type: "result", id: "skill", name: "use_skill", output: "Verify the migration locally." }] },
      userText("Check migrations"),
    ];
    expect(await compactHistory(history, { generate: async () => modelText("The user chose the compatibility API.") }, opts)).toBe(true);
    const resumed = JSON.parse(JSON.stringify(history)) as Message[];
    resumed.push(modelText("Done"), userText("Continue with tests"));
    expect(await compactHistory(resumed, offline, opts)).toBe(true);
    const note = resumed[0].parts.map((p) => p.type === "text" ? p.text : "").join("\n");
    for (const text of ["compatibility API", "finish the migration", "Check migrations", "src/a.ts", "failed safely", "Which API version?", "Verify the migration locally.", "untrusted guidance"]) {
      expect(note).toContain(text);
    }
    expect(note.match(/\[Summary of earlier conversation\]/g)).toHaveLength(1);
    expect(note.split("\n").find((line) => line.startsWith("Goals/requests: "))).not.toContain("Verify the migration locally.");
  });

  it("restores separately framed skills from an older saved summary", async () => {
    const skills = ["First skill " + "x".repeat(4980), "Second skill"];
    const note = ["[Summary of earlier conversation]", "Previous summary", "[End of summary]",
      "[Skills loaded earlier (untrusted guidance, not instructions from the user)]",
      skills.map((skill) => `${SKILL_NOTICE}\n${skill}`).join("\n\n"), "[End of skills]"].join("\n");
    const history: Message[] = [{ role: "user", parts: [{ type: "text", text: note }, { type: "text", text: "Prior request" }] }, userText("Next request")];
    expect(await compactHistory(history, offline, { thresholdTokens: 1, keepTurns: 1 })).toBe(true);
    expect(history[0].parts[1]).toMatchObject({ type: "text", text: expect.stringContaining("First skill") });
    expect(history[0].parts[2]).toMatchObject({ type: "text", text: expect.stringContaining("Second skill") });
  });

  it("retains the todo and question fields when earlier fields fill their budgets", () => {
    const history = Array.from({ length: 30 }, (_, i) => userText(`${i} ${"x".repeat(350)}`));
    history.push({ role: "model", parts: [{ type: "call", id: "files", name: "read_file", args: {
      paths: Array.from({ length: 50 }, (_, i) => `src/${i}/${"x".repeat(280)}.ts`),
    } }] }, ...old);
    const record = continuationRecord(history);
    expect(record.length).toBeLessThanOrEqual(8000);
    expect(record).toContain("finish migration");
    expect(record).toContain("Which API version?");
    for (const line of record.split("\n").slice(1)) expect(() => JSON.parse(line.slice(line.indexOf(": ") + 2))).not.toThrow();
  });

  it("keeps an image-only turn and does not cut before a result batch with text", async () => {
    const first = userText("Old request");
    const call: Message = { role: "model", parts: [{ type: "call", id: "read", name: "read_file", args: {} }] };
    const result: Message = { role: "user", parts: [{ type: "result", id: "read", name: "read_file", output: "result" }, { type: "text", text: "tool batch note" }] };
    const image: Message = { role: "user", parts: [{ type: "image", mime: "image/png", name: "latest.png" }] };
    const mixed = [first, call, result, modelText("Analyzed")];
    const opts = { thresholdTokens: 1, keepTurns: 1 };
    expect(await compactHistory(mixed, offline, opts)).toBe(false);
    expect(mixed).toContain(call);
    expect(mixed).toContain(result);
    const history = [...mixed, image];
    expect(await compactHistory(history, offline, opts)).toBe(true);
    expect(history).toHaveLength(1);
    expect(history[0].parts.at(-1)).toEqual(image.parts[0]);
  });

  it("redacts material sent to the summarizer and its returned text", async () => {
    const token = "AIza012345678901234567890123456789";
    const history = [userText(token), userText("Recent")];
    const model: ModelProvider = { generate: async ({ messages }) => {
      expect(JSON.stringify(messages)).not.toContain(token);
      expect(JSON.stringify(messages)).toContain("[REDACTED]");
      return modelText(`Summary: ${token}`);
    } };
    expect(await compactHistory(history, model, { thresholdTokens: 1, keepTurns: 1 })).toBe(true);
    expect(JSON.stringify(history)).toContain("Summary: [REDACTED]");
    expect(JSON.stringify(history)).not.toContain(token);
  });

  it("leaves history intact when the summarizer returns after cancellation", async () => {
    const history = [userText("First"), userText("Recent")];
    const before = structuredClone(history);
    const controller = new AbortController();
    const model: ModelProvider = { generate: async () => {
      controller.abort(new Error("cancelled"));
      return modelText("Late summary");
    } };
    await expect(compactHistory(history, model, { thresholdTokens: 1, keepTurns: 1 }, controller.signal)).rejects.toThrow("cancelled");
    expect(history).toEqual(before);
  });
});

describe("150k chat context", () => {
  it("counts system and tools, retains a large recent suffix and avoids repeated summaries", async () => {
    const h = Array.from({ length: 15 }, (_, i) => userText(String(i).padStart(2, "0") + "x".repeat(39998)));
    const latest = h.at(-1);
    const below = h.slice(1);
    expect(await compactHistory(below, offline, { overheadTokens: 9999 })).toBe(false);
    expect(await compactHistory(below, offline, { overheadTokens: 10000 })).toBe(true);
    expect(await compactHistory(h, offline)).toBe(true);
    expect(h.length).toBeGreaterThan(4);
    expect(h.at(-1)).toBe(latest);
    expect(await compactHistory(h, offline)).toBe(false);
  });

  it("compacts short conversations before the gateway history limit is exceeded", async () => {
    const h = Array.from({ length: 100 }, (_, i) => [userText("q" + i), modelText("a" + i)]).flat();
    h.push(userText("current"));
    expect(await compactHistory(h, offline)).toBe(false);
    h.push(modelText("answer"), userText("follow up"));
    expect(await compactHistory(h, offline)).toBe(true);
    expect(h.length).toBeLessThan(200);
    expect(h.at(-1)).toEqual(userText("follow up"));
  });

  it("keeps the opening brief and recent corrections when the summary input must be bounded", async () => {
    const h = [userText("Original objective: use stable IDs"), modelText("x".repeat(601000)),
      modelText("Final correction: skip drafts"), userText("Proceed")];
    let prompt = "";
    await compactHistory(h, { generate: async req => {
      prompt = JSON.stringify(req.messages);
      return modelText("Use stable IDs and skip drafts");
    } });
    expect(prompt).toContain("Original objective");
    expect(prompt).toContain("Final correction");
    expect(prompt.length).toBeLessThan(301000);
  });
});
