import { describe, expect, it } from "vitest";
import {
  EMPTY_QUESTIONS, answeredLine, buildAnswer, canSubmit, firstPending, initialDraft, isImmediate, normalizeRequest, pendingOf,
  reduceQuestions, summarizeAnswer, visibleEntries, type QState, type QuestionReq,
} from "./useQuestions.js";

const opts = [{ label: "Alpha", description: "first" }, { label: "Beta", value: "b" }, { label: "Gamma" }];
const req = (o: Partial<QuestionReq> = {}): QuestionReq => normalizeRequest({ id: "q1", question: "Pick?", options: opts, allowFreeText: false, ...o })!;
const add = (s: QState, r: QuestionReq) => reduceQuestions(s, { type: "request", req: r });

describe("normalizeRequest", () => {
  it("rejects invalid payloads", () => {
    expect(normalizeRequest(null)).toBeNull();
    expect(normalizeRequest({ id: "x" })).toBeNull();
    expect(normalizeRequest({ question: "?" })).toBeNull();
  });
  it("drops bad options, forces free text when nothing else is answerable", () => {
    const r = normalizeRequest({ id: "a", question: "?", options: [{ label: "" }, 3, { label: "ok" }], multiSelect: true })!;
    expect(r.options).toHaveLength(1);
    const none = normalizeRequest({ id: "a", question: "?", multiSelect: true })!;
    expect(none.allowFreeText).toBe(true);
    expect(none.multiSelect).toBe(false);
  });
});

describe("queue + reducer", () => {
  it("queues in order and only shows the first pending", () => {
    let s = add(EMPTY_QUESTIONS, req({ id: "a" }));
    s = add(s, req({ id: "b" }));
    s = add(s, req({ id: "a" })); // duplicate ignored
    expect(pendingOf(s).map((e) => e.req.id)).toEqual(["a", "b"]);
    expect(visibleEntries(s).map((e) => e.req.id)).toEqual(["a"]);
    s = reduceQuestions(s, { type: "answered", id: "a", answer: { selected: ["b"] } });
    expect(firstPending(s)?.req.id).toBe("b");
    expect(visibleEntries(s).map((e) => e.req.id)).toEqual(["a", "b"]);
  });
  it("cancel marks pending as cancelled but leaves answered alone", () => {
    let s = add(add(EMPTY_QUESTIONS, req({ id: "a" })), req({ id: "b" }));
    s = reduceQuestions(s, { type: "answered", id: "a", answer: { selected: ["Alpha"] } });
    s = reduceQuestions(s, { type: "cancel", id: "a" });
    s = reduceQuestions(s, { type: "cancel", id: "b" });
    expect(s.entries.map((e) => e.status)).toEqual(["answered", "cancelled"]);
    expect(answeredLine(s.entries[1]!)).toBe("Question cancelled");
  });
  it("sending / failed / retry / skipped", () => {
    let s = add(EMPTY_QUESTIONS, req());
    s = reduceQuestions(s, { type: "sending", id: "q1", answer: { selected: ["Alpha"] } });
    expect(s.entries[0]!.sending).toBe(true);
    s = reduceQuestions(s, { type: "failed", id: "q1", message: "boom" });
    expect(s.entries[0]).toMatchObject({ sending: false, error: "boom", status: "pending", lastAnswer: { selected: ["Alpha"] } });
    s = reduceQuestions(s, { type: "answered", id: "q1", answer: { cancelled: true } });
    expect(s.entries[0]!.status).toBe("skipped");
    expect(answeredLine(s.entries[0]!)).toBe("You skipped this question");
  });
  it("reset clears", () => {
    expect(reduceQuestions(add(EMPTY_QUESTIONS, req()), { type: "reset" }).entries).toEqual([]);
  });
});

describe("answers", () => {
  it("single select", () => {
    expect(buildAnswer(req(), { picked: ["Alpha", "b"], other: false, text: "ignored" })).toEqual({ selected: ["Alpha"] });
    expect(canSubmit(req(), { picked: [], other: false, text: "" })).toBe(false);
  });
  it("multi select uses value when present and drops unknown keys", () => {
    const r = req({ multiSelect: true });
    expect(buildAnswer(r, { picked: ["b", "Gamma", "nope"], other: false, text: "" })).toEqual({ selected: ["b", "Gamma"] });
  });
  it("free text only", () => {
    const r = normalizeRequest({ id: "f", question: "?", allowFreeText: true })!;
    expect(buildAnswer(r, { picked: [], other: false, text: "  hello " })).toEqual({ text: "hello" });
    expect(canSubmit(r, { picked: [], other: false, text: "  " })).toBe(false);
  });
  it("other: single replaces options, multi adds text", () => {
    const single = req({ allowFreeText: true });
    expect(buildAnswer(single, { picked: ["Alpha"], other: true, text: "mine" })).toEqual({ text: "mine" });
    expect(buildAnswer(single, { picked: ["Alpha"], other: false, text: "mine" })).toEqual({ selected: ["Alpha"] });
    const multi = req({ allowFreeText: true, multiSelect: true });
    expect(buildAnswer(multi, { picked: ["Alpha"], other: true, text: "mine" })).toEqual({ selected: ["Alpha"], text: "mine" });
    expect(canSubmit(multi, { picked: [], other: true, text: "" })).toBe(false);
  });
  it("isImmediate / initialDraft", () => {
    expect(isImmediate(req())).toBe(true);
    expect(isImmediate(req({ allowFreeText: true }))).toBe(false);
    expect(isImmediate(req({ multiSelect: true }))).toBe(false);
    expect(initialDraft(req({ defaultValue: "b" })).picked).toEqual(["b"]);
    expect(initialDraft(req({ allowFreeText: true, defaultValue: "zzz" }))).toEqual({ picked: [], other: true, text: "zzz" });
  });
  it("summaries", () => {
    const r = req({ multiSelect: true, allowFreeText: true });
    expect(summarizeAnswer(r, { selected: ["b", "Gamma"], text: "x" })).toBe("Beta, Gamma, “x”");
    expect(summarizeAnswer(r, { cancelled: true })).toBe("Skipped");
    expect(summarizeAnswer(r, {})).toBe("(no answer)");
    let s = add(EMPTY_QUESTIONS, r);
    s = reduceQuestions(s, { type: "answered", id: "q1", answer: { selected: ["b"] } });
    expect(answeredLine(s.entries[0]!)).toBe("You answered: Beta");
  });
});
