import { expect, it } from "vitest";
import { TurnTracker, type TurnOutcome } from "../../sidecar/turn.js";
import { reduceTurns } from "../hooks/useTurns.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkLog, turnTokenDetail } from "./WorkLog.js";

function fixture() {
  let state: ReturnType<typeof reduceTurns> = {};
  const tracker = new TurnTracker("fixture", (event, payload) => { state = reduceTurns(state, event, payload); });
  return { tracker, get: () => state.fixture! };
}

it("TX19 displays observed interruption counts separately, even with zero completed calls", () => {
  const f = fixture();
  f.tracker.addChars(400);
  f.tracker.recordInterruptedUsage({ inputTokens: 11, outputTokens: 0, thoughtTokens: Number.NaN, cachedTokens: 2 });
  f.tracker.recordInterruptedUsage({ inputTokens: 3, outputTokens: 2, cachedTokens: -1 });
  f.tracker.end("failed");
  f.tracker.recordInterruptedUsage({ outputTokens: 999 }); // closed turn cannot be updated
  expect(f.get().stats).toMatchObject({
    turns: 0, outputTokens: 0, outputTokenSource: "unknown", tokensPerSec: 0,
    interruptedUsage: { inputTokens: 14, outputTokens: 2, cachedTokens: 2 },
  });
  expect(f.get().stats?.interruptedUsage).not.toHaveProperty("thoughtTokens");
  const html = renderToStaticMarkup(createElement(WorkLog, { turn: f.get() }));
  expect(html).toContain("Observed before interruption (tokens): input 14, output 2, cached 2");
  expect(html).not.toContain("tok/s");
});

it("TX19 keeps a completed reply's throughput separate from prior interrupted attempts", () => {
  const f = fixture();
  f.tracker.recordInterruptedUsage({ outputTokens: 80 });
  f.tracker.usage({ outputTokens: 20 }, 500);
  f.tracker.end("completed");
  expect(f.get().stats).toMatchObject({ turns: 1, tokensPerSec: 40, outputTokens: 20, interruptedUsage: { outputTokens: 80 } });
  expect(turnTokenDetail(f.get())).toContain("40.0 reported tok/s (model-call time) · Observed before interruption (tokens): output 80");
});

it("TX21 preserves observed input separately from completion counts", () => {
  const f = fixture();
  f.tracker.usage({inputTokens:2048, outputTokens:10}, 500);
  f.tracker.usage({inputTokens:0, outputTokens:10}, 500);
  f.tracker.end();
  expect(f.get().stats).toMatchObject({observedInputTokens:2048, outputTokens:20});
  expect(renderToStaticMarkup(createElement(WorkLog,{turn:f.get()}))).toContain("Observed input tokens: 2048");
});

it("TX22 keeps observed thought tokens with missing output instead of guessing zero", () => {
  const f = fixture();
  f.tracker.addChars(20);
  f.tracker.thought("not double counted as estimated output", true);
  f.tracker.usage({thoughtTokens:8}, 500);
  f.tracker.end();
  expect(f.get().stats).toMatchObject({observedThoughtTokens:8, outputTokens:13, outputTokenSource:"mixed", tokensPerSec:0});
  const noOutput = fixture();
  noOutput.tracker.usage({thoughtTokens:7}, 500);
  noOutput.tracker.end();
  expect(noOutput.get().stats).toMatchObject({observedThoughtTokens:7, outputTokenSource:"unknown", tokensPerSec:0});
  expect(renderToStaticMarkup(createElement(WorkLog,{turn:noOutput.get()}))).toContain("Observed thought tokens: 7");
});

it("shows measured model activity without requiring or inventing a tool trace", () => {
  const f = fixture();
  f.tracker.usage({ outputTokens: 20 }, 500);
  f.tracker.end();
  expect(f.get().steps).toEqual([]);
  const html = renderToStaticMarkup(createElement(WorkLog, { turn: f.get() }));
  expect(html).toContain('aria-label="Model activity"');
  expect(html).toContain("40.0 reported tok/s");
  expect(html).not.toContain("Recorded steps");
});

it("shows only provider-reported throughput across matching positive model windows", () => {
  const f = fixture();
  f.tracker.addChars(800); // normal visible text must not be added to a provider result
  f.tracker.usage({outputTokens: 10, thoughtTokens: 10}, 500);
  f.tracker.usage({outputTokens: 20}, 500);
  f.tracker.end();
  expect(f.get().stats).toMatchObject({outputTokens:40, outputTokenSource:"reported", tokensPerSec:40});
  expect(turnTokenDetail(f.get())).toBe("40.0 reported tok/s (model-call time)");
});

it("labels mixed and estimated counts without borrowing a rate", () => {
  const mixed = fixture();
  mixed.tracker.usage({outputTokens: 10}, 500);
  mixed.tracker.addChars(40);
  mixed.tracker.usage({}, 250);
  mixed.tracker.end();
  expect(mixed.get().stats).toMatchObject({outputTokens:20, outputTokenSource:"mixed", tokensPerSec:0});
  expect(turnTokenDetail(mixed.get())).toBe("Reported + estimated tokens: ~20");
  const estimate = fixture();
  estimate.tracker.addChars(80);
  estimate.tracker.discardReplyEstimate();
  estimate.tracker.addChars(17);
  estimate.tracker.usage({}, 250);
  estimate.tracker.end();
  expect(estimate.get().stats).toMatchObject({outputTokens:5, outputTokenSource:"estimated", tokensPerSec:0});
  expect(turnTokenDetail(estimate.get())).toBe("Estimated tokens: ~5");
});

it.each(["cancelled", "interrupted", "failed", "connection-required"] as TurnOutcome[])("hides unpaired partial throughput on a %s turn", outcome => {
  const f = fixture();
  f.tracker.usage({outputTokens:20}, 500);
  f.tracker.addChars(60);
  f.tracker.end(outcome);
  expect(f.get().stats).toMatchObject({tokensPerSec:0, outputTokenSource:"mixed"});
  expect(turnTokenDetail(f.get())).toBe("");
});

it("hides historic unproven rates and incomplete timing without changing the recorded turn", () => {
  const f = fixture();
  f.tracker.usage({outputTokens:20}, 500);
  f.tracker.usage({outputTokens:20}, 0);
  f.tracker.end();
  expect(f.get().stats).toMatchObject({outputTokens:40, outputTokenSource:"reported", tokensPerSec:0});
  expect(turnTokenDetail(f.get())).toBe("");
  const old = {...f.get(), stats: {...f.get().stats!, outputTokenSource:undefined, tokensPerSec:200}};
  expect(turnTokenDetail(old)).toBe("");
});

it("does not infer output or speed from invalid counts or a reply with no observed text", () => {
  const f = fixture();
  f.tracker.usage({outputTokens:10}, 500);
  f.tracker.usage({outputTokens:Number.NaN}, 400);
  f.tracker.end();
  expect(f.get().stats).toMatchObject({outputTokenSource:"unknown", tokensPerSec:0});
  expect(turnTokenDetail(f.get())).toBe("");
});
