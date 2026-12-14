import { expect, it, vi } from "vitest";
import { buildSystemPrompt, MAX_SYSTEM_PROMPT_BYTES, modeNote, UNTRUSTED_NOTICE } from "@coatcard/core";
import { aimagicModel } from "./aimagic.js";

it("keeps critical instructions in the system role of the actual gateway request", async () => {
  const mode = modeNote("plan");
  const system = buildSystemPrompt({
    cwd: "/workspace", modeNote: mode, required: ["Never retry denied actions."],
    dynamic: ["<project>" + "x".repeat(9500) + "</project>", "Keep file labels short."],
  });
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ text: "Synthetic answer." });
  });
  const model = aimagicModel({ token: "synthetic-token", baseUrl: "https://gateway.example.test", fetchImpl });
  await model.generate({ system, messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }], tools: [] });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(calls[0].systemInstruction).toBe(system);
  expect(Buffer.byteLength(String(calls[0].systemInstruction))).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_BYTES);
  expect(calls[0].systemInstruction).toContain(UNTRUSTED_NOTICE);
  expect(calls[0].systemInstruction).toContain(mode);
  expect(calls[0].systemInstruction).toContain("Never retry denied actions.");
  expect(calls[0].history).toBeUndefined();
});
