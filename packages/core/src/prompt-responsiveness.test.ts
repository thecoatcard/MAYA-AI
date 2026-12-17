import { describe, expect, it } from "vitest";
import { ASK_GUIDANCE, buildSystemPrompt, buildSystemPromptBounded, EMAIL_GUIDANCE, RESPONSE_STYLE, UNTRUSTED_NOTICE } from "./prompt.js";

describe("shared response guidance", () => {
  it("distinguishes quick answers from progress that changes the user's next action", () => {
    const prompt = buildSystemPrompt({ cwd: "/workspace" });
    expect(prompt).toContain(RESPONSE_STYLE);
    expect(RESPONSE_STYLE).toContain("Lead with the answer, result, or decision needed");
    expect(RESPONSE_STYLE).toContain("Simple factual questions get one or two sentences");
    expect(RESPONSE_STYLE).toContain("if the surface supports visible updates");
    expect(RESPONSE_STYLE).toContain("Don't narrate routine steps or repeat updates");
  });

  it("distinguishes verification from inference and limits questions to useful decisions", () => {
    expect(RESPONSE_STYLE).toContain("what you verified, what you inferred");
    expect(RESPONSE_STYLE).toContain("End with a concrete next action if one is needed");
    expect(ASK_GUIDANCE).toContain("one focused question");
    expect(ASK_GUIDANCE).toContain("This never replaces required confirmation");
  });

  it("turns a short study-note request into a substantial, scoped first pass without bypassing confirmation", () => {
    const { system, dropped } = buildSystemPromptBounded({
      cwd: "/workspace", persona: "a careful, concise voice-first assistant",
      guidance: ["Choose tools only if available."], dynamic: ["workspace fixture"],
    });
    expect(dropped).toEqual([]);
    expect(system).toContain("Keep chat updates and delivery messages brief, not the requested notes, guide, or artifact");
    expect(system).toContain("infer a reasonable audience and scope; state any important assumption in one line");
    expect(system).toContain("'Java notes' can start with beginner Java fundamentals, explanations, runnable examples, common mistakes, and practice");
    expect(system).toContain("Follow explicit audience, scope, and length when provided");
    expect(system).toContain("the action is unsafe to guess or irreversible, or essential source facts remain unavailable");
    expect(system).toContain("one focused question");
    expect(system).toContain("Never invent missing facts. This never replaces required confirmation.");
  });
  it("keeps the common prefix stable, while safety and approval guidance still precede dynamic context", () => {
    const params = { cwd: "/workspace", toolNames: ["gmail_send"], modeNote: "Mode: fixture plan" };
    const a = buildSystemPrompt({ ...params, dynamic: ["first dynamic note"] });
    const b = buildSystemPrompt({ ...params, dynamic: ["second dynamic note"] });
    expect(a.split("\n\nfirst dynamic note")[0]).toBe(b.split("\n\nsecond dynamic note")[0]);
    expect(a.indexOf(UNTRUSTED_NOTICE)).toBeLessThan(a.indexOf(RESPONSE_STYLE));
    expect(a.indexOf(EMAIL_GUIDANCE)).toBeLessThan(a.indexOf("first dynamic note"));
    const tight = buildSystemPromptBounded(params, 650).system;
    expect(tight).toContain(UNTRUSTED_NOTICE);
    expect(tight).toContain(params.modeNote);
  });
});
