import { expect, it, vi } from "vitest";
import { buildSystemPrompt, modeNote, UNTRUSTED_NOTICE } from "@coatcard/core";
import { aimagicModel } from "./aimagic.js";

it("keeps critical instructions in the system role of the actual gateway request", async () => {
  const mode = modeNote("plan");
  const system = buildSystemPrompt({
    cwd: "/workspace", modeNote: mode, guidance: ["Never retry denied actions."],
    dynamic: ["<project>" + "x".repeat(9500) + "</project>", "Keep file labels short."],
  });
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ text: "Synthetic answer." });
  });
  const model = aimagicModel({ token: "synthetic-token", baseUrl: "https://aimagicbackend.onrender.com", fetchImpl });
  await model.generate({ system, messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }], tools: [] });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  // The system string passed through exactly as given (unbounded; bounding is upstream).
  expect(calls[0].systemInstruction).toBe(system);
  expect(String(calls[0].systemInstruction).length).toBeGreaterThan(8000);
  expect(calls[0].systemInstruction).toContain(UNTRUSTED_NOTICE);
  expect(calls[0].systemInstruction).toContain(mode);
  expect(calls[0].systemInstruction).toContain("Never retry denied actions.");
  expect(calls[0].history).toBeUndefined();
});
