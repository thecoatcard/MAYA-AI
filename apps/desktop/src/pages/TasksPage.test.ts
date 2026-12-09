import { describe, expect, it } from "vitest";
import { composeTaskPrompt, taskTodosForDisplay } from "./TasksPage.js";

describe("composeTaskPrompt", () => {
  it("includes text files before the task instruction", () => {
    expect(composeTaskPrompt([{ name: "notes.txt", text: "hello" }], "Summarize", false))
      .toBe("Attached file notes.txt:\n```\nhello\n```\n\nSummarize");
  });

  it("supports files or images without a typed prompt", () => {
    expect(composeTaskPrompt([{ name: "notes.txt", text: "hello" }], "  ", false)).toContain("Attached file notes.txt:");
    expect(composeTaskPrompt([], "", true)).toBe("Look at the attached image(s).");
    expect(composeTaskPrompt([], "", false)).toBe("");
  });
});

describe("taskTodosForDisplay", () => {
  it("stops active plan items when their task is terminal", () => {
    expect(taskTodosForDisplay([{ content: "work", status: "in_progress" }, { content: "done", status: "completed" }], true))
      .toEqual([{ content: "work", status: "stopped" }, { content: "done", status: "completed" }]);
  });

  it("preserves live status while a task is active", () => {
    expect(taskTodosForDisplay([{ content: "work", status: "in_progress" }], false)[0]?.status).toBe("in_progress");
  });
});
